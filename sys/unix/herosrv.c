/* NetHack 5.0 herosrv.c */
/* NetHack may be freely redistributed.  See license for details. */

/*
 * Server mode:  nethack --server=FILE
 *
 * The game has no terminal of its own.  A host program, multihero/server,
 * starts it with a pair of connected descriptors for each hero, which carry
 * whatever the hero's interface and client understand, and one more pair,
 * the control channel, for messages between the host and the game.
 *
 * FILE has a line for each setting, a word and a value.  First
 *      control FD
 *      debug           (wizard mode, for tests; sysconf must allow it)
 *      restore         (go on with the saved game, which must be there and
 *                      have as many heroes, in the same order; without this
 *                      there must be none)
 * and then for each hero
 *      hero FD
 *      name NAME       (letters and digits)
 *      role ROLE  race RACE  gender GENDER  align ALIGNMENT
 *                      (one per line; what's missing is left to chance)
 *      size ROWS COLS
 *      option TEXT     (as many as needed; see allowed_options[])
 *      away            (their player isn't there: set the hero aside)
 *      interface recorder
 *                      (only for tests: see testseed_recorder())
 *
 * On the control channel every message is a line.  The game sends JSON:
 *      {"type":"waiting","hero":N,"at":"command" or "prompt","turn":T,
 *       "attacked":true or false,"arrows":"kjlh"}
 *              hero N's next key is needed; 'attacked' means that they have
 *              been attacked since the previous message of this kind, so
 *              what was typed ahead is out of date; 'arrows' are the keys
 *              that go up, down, right and left, which the number_pad
 *              option and key bindings change
 *      {"type":"left","hero":N,
 *       "how":"died" or "quit" or "escaped" or "ascended"}
 *              hero N is out of the game, but others are still in it;
 *              the file "heroN.txt" tells how they did.  It is written for
 *              the last hero too, with whom the game ends.
 *      {"type":"aside","hero":N,"on":true or false}
 *              hero N has been set aside, or is back; see "away"
 *      {"type":"save","hero":N}
 *              hero N, who isn't the only one, would like to save the game
 *      {"type":"saved","turn":T}
 *              there is a new saved game; see herosrv_between_rounds()
 *      {"type":"error","text":"..."}
 *              the game can't start
 * and the host sends words:
 *      auto N 1        play hero N automatically: prompts are cancelled and
 *                      turns are passed; but when that is so for every hero,
 *                      the game waits at the command prompt, because without
 *                      anybody to wait for they would starve in a second
 *      auto N 0        stop doing so; if hero N has been set aside, they
 *                      return
 *      away N          play hero N automatically and, as soon as nothing
 *                      threatens them, set them aside: they disappear, and
 *                      no time passes for them; but one hero always stays
 *      save            save the game and exit, as soon as possible
 * The game does the same as for "save" when the channel is closed.
 *
 * The saved game is the file "save/game".  It is written now and then while
 * the game goes on, and always complete.  It is only deleted when the game
 * is over, so after a crash the game can go on from there.
 */

#include "hack.h"

#ifdef HERO_SERVER

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>

struct hero_slot {
    int fd;                 /* both for keys and for output; -1: closed */
    FILE *out;
    char name[PL_NSIZ];
    int role, race, gend, align;
    int rows, cols;
    char *options;          /* separated by newlines */
    char keys[128];         /* read but not used yet */
    int nkeys, nextkey;
    boolean is_auto;        /* played automatically */
    boolean was_attacked;
    boolean is_away;        /* to be set aside */
#ifdef NH_TESTSEED
    boolean is_recorder;    /* see testseed_recorder() */
#endif
    long calm_since;        /* turn; nothing has threatened them since then */
};

/* turns between saves; shorter if somebody has changed levels */
#define SAVE_INTERVAL 100L
#define SAVE_INTERVAL_LEVEL 10L
/* turns without danger until a hero is set aside */
#define CALM_TURNS 20L

ATTRNORETURN static void server_error(const char *, const char *) NORETURN;
static int check_fd(const char *);
static void server_line(char *);
static void check_hero(struct hero_slot *);
static boolean is_allowed_option(const char *);
static void hero_options_line(char *);
static void control_send(const char *);
static void control_command(char *);
static void control_read(void);
static void hero_read(struct hero_slot *);
static void server_poll(struct hero_slot *, int);
static boolean is_everyone_auto(void);
static void arrow_keys(char *);
static int hero_wait(void);
static void aside_send(int, boolean);
static void away_heroes(void);
#ifdef NH_TESTSEED
static void testseed_away(void);
static void testseed_recorder(void);
static void rec_message(const char *);
static winid rec_create_nhwindow(int);
static void rec_putstr(winid, int, const char *);
static void rec_print_glyph(winid, coordxy, coordxy, const glyph_info *,
                            const glyph_info *);
static void rec_add_menu(winid, const glyph_info *, const anything *, char,
                         char, int, int, const char *, unsigned int);
static void rec_status_update(int, genericptr_t, int, int, int,
                              unsigned long *);
static int rec_nh_poskey(coordxy *, coordxy *, int *);
static char rec_yn_function(const char *, const char *, char);
static char *rec_getmsghistory(boolean);
static void rec_putmsghistory(const char *, boolean);
#endif

boolean is_hero_server = FALSE;

static struct hero_slot slots[MAXHEROES];
static int nslots = 0;
static int control_fd = -1;
static char control_buf[256];
static int control_len = 0;
static boolean is_debug_game = FALSE;
static boolean is_restore_wanted = FALSE;
static boolean is_save_due = FALSE;
static long last_save = 0L; /* turn */

/* what players may set when a game starts.  The option parser was written
   for files that can be trusted; nothing here names a file, changes how the
   program talks to its terminal, or belongs to the game rather than to one
   hero. */
static const char *const allowed_options[] = {
    "acoustics", "autodescribe", "autodig", "autoopen", "autopickup",
    "autoquiver", "autounlock", "boulder", "catname", "cmdassist", "color",
    "confirm", "customcolors", "customsymbols", "dark_room", "disclose",
    "dogname", "dropped_nopick", "extmenu", "fireassist", "fixinv",
    "force_invmenu", "fruit", "help", "herecmd_menu", "hilite_pet",
    "hilite_pile", "hilite_status", "hitpointbar", "horsename",
    "implicit_uncursed", "legacy", "lit_corridor", "lootabc",
    "mention_decor", "mention_walls", "menucolors", "menu_headings",
    "menu_objsyms", "menustyle", "msg_window", "msghistory", "nudist",
    "number_pad", "packorder", "paranoid_confirmation", "pauper", "petattr",
    "pettype", "pickup_burden", "pickup_stolen", "pickup_thrown",
    "pickup_types", "pile_limit", "price_quotes", "pushweapon",
    "query_menu", "quick_farsight", "rest_on_space", "runmode", "safe_pet",
    "safe_wait", "showexp", "showrace", "showdamage", "sortdiscoveries",
    "sortloot", "sortpack", "sortvanquished", "sparkle", "spot_monsters",
    "standout", "statushilites", "statuslines", "symset", "roguesymset",
    "time", "tips", "tombstone", "travel", "tutorial", "use_darkgray",
    "use_inverse", "verbose", "whatis_coord", "whatis_filter",
    "whatis_menu", "whatis_moveskip",
};

/* the host has made a mistake; the game can't start */
static void
server_error(const char *text, const char *detail)
{
    char buf[BUFSZ], *p;

    Snprintf(buf, sizeof buf, "%s%s%s", text, *detail ? ": " : "", detail);
    /* no need for real quoting: nothing here is more than plain text */
    for (p = buf; *p; ++p)
        if (*p == '"' || *p == '\\' || (uchar) *p < ' ' || (uchar) *p > '~')
            *p = '?';
    if (control_fd >= 0) {
        char msg[BUFSZ + 40];

        Snprintf(msg, sizeof msg, "{\"type\":\"error\",\"text\":\"%s\"}\n",
                 buf);
        control_send(msg);
    }
    fprintf(stderr, "nethack --server: %s\n", buf);
    exit(EXIT_FAILURE);
}

/* a descriptor's number in FILE; it must be open */
static int
check_fd(const char *value)
{
    int fd = atoi(value), fl;

    if (fd < 3 || (fl = fcntl(fd, F_GETFL)) == -1)
        server_error("not an open descriptor", value);
    /* waiting is done with poll(), and output may block */
    (void) fcntl(fd, F_SETFL, fl & ~O_NONBLOCK);
    (void) fcntl(fd, F_SETFD, FD_CLOEXEC);
    return fd;
}

/* handle a line of FILE */
static void
server_line(char *line)
{
    char *value = strchr(line, ' ');
    struct hero_slot *slot = nslots ? &slots[nslots - 1] : 0;

    if (value)
        *value++ = '\0';
    else
        value = eos(line);

    if (!*line || *line == '#') {
        return;
    } else if (!strcmp(line, "control")) {
        control_fd = check_fd(value);
    } else if (!strcmp(line, "debug")) {
        is_debug_game = TRUE;
    } else if (!strcmp(line, "restore")) {
        is_restore_wanted = TRUE;
    } else if (!strcmp(line, "hero")) {
        if (nslots == MAXHEROES)
            server_error("too many heroes", "");
        slot = &slots[nslots++];
        slot->fd = check_fd(value);
        if (!(slot->out = fdopen(slot->fd, "w")))
            server_error("can't write to descriptor", value);
        slot->role = slot->race = slot->gend = slot->align = ROLE_RANDOM;
        slot->rows = 24;
        slot->cols = 80;
    } else if (!slot) {
        server_error("not about a hero", line);
    } else if (!strcmp(line, "name")) {
        if (strlen(value) >= sizeof slot->name)
            server_error("name is too long", value);
        Strcpy(slot->name, value);
    } else if (!strcmp(line, "role")) {
        slot->role = str2role(value);
    } else if (!strcmp(line, "race")) {
        slot->race = str2race(value);
    } else if (!strcmp(line, "gender")) {
        slot->gend = str2gend(value);
    } else if (!strcmp(line, "align")) {
        slot->align = str2align(value);
    } else if (!strcmp(line, "size")) {
        if (sscanf(value, "%d %d", &slot->rows, &slot->cols) != 2
            || slot->rows < 24 || slot->rows > 200
            || slot->cols < 80 || slot->cols > 250)
            server_error("bad size", value);
    } else if (!strcmp(line, "away")) {
        slot->is_auto = slot->is_away = TRUE;
        slot->calm_since = -CALM_TURNS; /* don't wait */
    } else if (!strcmp(line, "option")) {
        size_t oldlen = slot->options ? strlen(slot->options) : 0;
        char *joined = (char *) alloc((unsigned) (oldlen + strlen(value)
                                                  + 2));

        Sprintf(joined, "%s%s\n", oldlen ? slot->options : "", value);
        if (slot->options)
            free((genericptr_t) slot->options);
        slot->options = joined;
#ifdef NH_TESTSEED
    } else if (!strcmp(line, "interface") && !strcmp(value, "recorder")) {
        slot->is_recorder = TRUE;
#endif
    } else {
        server_error("unknown setting", line);
    }
}

/* the host has checked all this too, but the rules are ours */
static void
check_hero(struct hero_slot *slot)
{
    const char *p;
    int role = slot->role, race = slot->race;

    for (p = slot->name; *p; ++p)
        if (!letter(*p) && !digit(*p))
            break;
    /* letter() includes '@' */
    if (!*slot->name || *p || strchr(slot->name, '@'))
        server_error("bad name", slot->name);
    if (role == ROLE_NONE || race == ROLE_NONE || slot->gend == ROLE_NONE
        || slot->align == ROLE_NONE)
        server_error("unknown role, race, gender or alignment of",
                     slot->name);
    /* ok_role() and so on accept a missing choice, but look at one at a
       time; the validxxx() functions look at pairs */
    if (role != ROLE_RANDOM
        && ((race != ROLE_RANDOM && !validrace(role, race))
            || !ok_role(role, race, slot->gend, slot->align)
            || !ok_race(role, race, slot->gend, slot->align)
            || !ok_gend(role, race, slot->gend, slot->align)
            || !ok_align(role, race, slot->gend, slot->align)))
        server_error("impossible combination for", slot->name);
}

/* read FILE; called while the command line is looked at */
void
herosrv_start(const char *fname)
{
    FILE *fp;
    char line[BUFSZ];
    int i, j;

    if (!(fp = fopen(fname, "r")))
        server_error("can't read", fname);
    while (fgets(line, sizeof line, fp)) {
        if (!strchr(line, '\n'))
            server_error("line is too long or incomplete", "");
        (void) strip_newline(line);
        server_line(line);
    }
    (void) fclose(fp);

    if (control_fd < 0)
        server_error("no control channel", "");
    if (!nslots)
        server_error("no heroes", "");
    for (i = 0; i < nslots; ++i) {
        check_hero(&slots[i]);
        for (j = 0; j < i; ++j)
            if (!strcmpi(slots[i].name, slots[j].name))
                server_error("two heroes have the name", slots[i].name);
    }
    /* a closed descriptor is noticed when it is read */
    (void) signal(SIGPIPE, SIG_IGN);
    is_hero_server = TRUE;
    heroes_create(nslots);
#ifdef NH_TESTSEED
    testseed_recorder(); /* the first hero; see herosrv_other_heroes() */
#endif
}

/* options and windows of the heroes after the first, for whom main() does
   the same */
void
herosrv_other_heroes(void)
{
    int i;

    for (i = 1; i < nslots; ++i) {
        hero_switch(i);
#ifdef NH_TESTSEED
        testseed_recorder();
#endif
        initoptions();
        u.uhp = 1;
        herosrv_hero();
        init_nhwindows((int *) 0, (char **) 0);
        herosrv_name();
        vision_init();
        init_sound_disp_gamewindows();
    }
    hero_switch(0);
}

void
herosrv_name(void)
{
    Strcpy(svp.plname, slots[gh.active_hero].name);
    gp.plnamelen = (int) strlen(svp.plname);
}

/* the active hero's name, role and so on; takes the place of looking for a
   user name and of the rest of the command line */
void
herosrv_hero(void)
{
    struct hero_slot *slot = &slots[gh.active_hero];

    herosrv_name();
    flags.initrole = slot->role;
    flags.initrace = slot->race;
    flags.initgend = slot->gend;
    flags.initalign = slot->align;
    gl.locknum = 0; /* name files after the hero */
    if (is_debug_game)
        wizard = TRUE, discover = FALSE;
}

/* the saved game has been looked for */
void
herosrv_restored(boolean is_restored)
{
    /* better no game than a new one in the place of the old one */
    if (is_restore_wanted && !is_restored)
        server_error("the saved game can't be restored", "");
    if (!is_restore_wanted && is_restored)
        server_error("there already is a saved game", "");
    last_save = svm.moves;
}

/* the active hero has died, or left the game in another way */
void
herosrv_left(int how)
{
    char msg[BUFSZ];

    Snprintf(msg, sizeof msg,
             "{\"type\":\"left\",\"hero\":%d,\"how\":\"%s\"}\n",
             gh.active_hero,
             (how == QUIT) ? "quit" : (how == ESCAPED) ? "escaped"
             : (how == ASCENDED) ? "ascended" : "died");
    control_send(msg);
}

/* the file for the active hero's end-of-game log, in the game's directory */
const char *
herosrv_dumplog(void)
{
    static char fname[20];

    Sprintf(fname, "hero%d.txt", gh.active_hero);
    return fname;
}

/* the size of the active hero's screen */
void
herosrv_screen_size(int *rows, int *cols)
{
    *rows = slots[gh.active_hero].rows;
    *cols = slots[gh.active_hero].cols;
}

/* 'text' is one option, perhaps negated or with a value */
static boolean
is_allowed_option(const char *text)
{
    char name[BUFSZ];
    const char *value;
    size_t len;
    int i;

    while (*text == '!' || !strncmpi(text, "no", 2))
        text += (*text == '!') ? 1 : (text[2] == '-') ? 3 : 2;
    len = strcspn(text, ":= \t");
    if (len >= sizeof name)
        return FALSE;
    (void) strncpy(name, text, len);
    name[len] = '\0';
    for (i = 0; i < SIZE(allowed_options); ++i)
        if (!strcmpi(name, allowed_options[i]))
            break;
    if (i == SIZE(allowed_options))
        return FALSE;
    /* these characters aren't what an xterm shows for them */
    if (!strcmpi(name, "symset") || !strcmpi(name, "roguesymset")) {
        value = text + len;
        value += strspn(value, ":= \t");
        if (strstri(value, "IBM"))
            return FALSE;
    }
    return TRUE;
}

/* one line of options, separated by commas */
static void
hero_options_line(char *line)
{
    char *next, one[BUFSZ];

    for (; line; line = next) {
        if ((next = strchr(line, ',')) != 0)
            *next++ = '\0';
        line = trimspaces(line);
        if (!*line)
            continue;
        if (strlen(line) >= sizeof one || !is_allowed_option(line)) {
            /* options are read again for some that have to wait */
            if (!config_unmatched_ignored())
                config_error_add("Option not available here: %.60s", line);
            continue;
        }
        Strcpy(one, line);
        (void) parseoptions(one, TRUE, TRUE);
    }
}

/* the active hero's options; takes the place of the configuration file */
void
herosrv_options(void)
{
    struct hero_slot *slot = &slots[gh.active_hero];
    char *text, *line, *next;

    /* nobody reads mail here */
#ifdef MAIL
    flags.biff = FALSE;
#endif
    if (!slot->options)
        return;
    config_error_init(FALSE, "options", FALSE);
    text = dupstr(slot->options);
    for (line = text; line && *line; line = next) {
        if ((next = strchr(line, '\n')) != 0)
            *next++ = '\0';
        hero_options_line(line);
    }
    free((genericptr_t) text);
    config_error_done();
}

/* where the interface of the active hero writes */
FILE *
hero_output(void)
{
    return is_hero_server ? slots[gh.active_hero].out : stdout;
}

/* monsters or something else have just attacked the active hero */
void
hero_attacked(void)
{
    if (is_hero_server) {
        slots[gh.active_hero].was_attacked = TRUE;
        slots[gh.active_hero].calm_since = svm.moves;
    }
}

static void
control_send(const char *msg)
{
    size_t len = strlen(msg);
    ssize_t n;

    while (len > 0 && control_fd >= 0) {
        n = write(control_fd, msg, len);
        if (n < 0 && errno != EINTR)
            break; /* reading will notice that the host has gone */
        if (n > 0)
            msg += n, len -= (size_t) n;
    }
}

/* a line from the host */
static void
control_command(char *line)
{
    int n, on;

    if (!strcmp(line, "save")) {
#ifdef HANGUPHANDLING
        if (!program_state.done_hup)
            hangup(0);
#endif
    } else if (sscanf(line, "auto %d %d", &n, &on) == 2 && n >= 0
               && n < nslots) {
        slots[n].is_auto = (on != 0);
        slots[n].is_away = FALSE;
    } else if (sscanf(line, "away %d", &n) == 1 && n >= 0 && n < nslots) {
        slots[n].is_auto = slots[n].is_away = TRUE;
        slots[n].calm_since = svm.moves;
    } else {
        fprintf(stderr, "nethack --server: unknown command \"%s\"\n", line);
    }
}

/* the control channel can be read */
static void
control_read(void)
{
    char *line, *end;
    ssize_t n = read(control_fd, control_buf + control_len,
                     sizeof control_buf - 1 - (size_t) control_len);

    if (n < 0 && errno == EINTR)
        return;
    if (n <= 0) { /* the host has gone */
        char save[] = "save";

        control_fd = -1;
        control_command(save);
        return;
    }
    control_len += (int) n;
    control_buf[control_len] = '\0';
    for (line = control_buf; (end = strchr(line, '\n')) != 0; line = end + 1) {
        *end = '\0';
        control_command(line);
    }
    control_len = (int) strlen(line);
    if (control_len == (int) sizeof control_buf - 1)
        control_len = 0; /* no command is that long */
    (void) memmove(control_buf, line, (size_t) control_len);
}

/* a hero's descriptor can be read, and all keys have been used */
static void
hero_read(struct hero_slot *slot)
{
    ssize_t n = read(slot->fd, slot->keys, sizeof slot->keys);

    if (n > 0) {
        slot->nkeys = (int) n;
        slot->nextkey = 0;
    } else if (n == 0 || errno != EINTR) {
        slot->fd = -1; /* 'out' stays open, but nobody will read it */
    }
}

/* look for something to read, for 'timeout' milliseconds or, if that's
   negative, until there is something; 'slot' is Null when only the host
   matters */
static void
server_poll(struct hero_slot *slot, int timeout)
{
    struct pollfd fds[2];

    /* poll() ignores negative descriptors */
    fds[0].fd = control_fd;
    fds[1].fd = slot ? slot->fd : -1;
    fds[0].events = fds[1].events = POLLIN;
    fds[0].revents = fds[1].revents = 0;
    if (poll(fds, 2, timeout) <= 0)
        return; /* nothing, or interrupted by a signal */
    if (fds[0].revents)
        control_read();
    if (slot && fds[1].revents)
        hero_read(slot);
}

static boolean
is_everyone_auto(void)
{
    int i;

    for (i = 0; i < nslots; ++i)
        if (!slots[i].is_auto && is_hero_playing(i))
            return FALSE;
    return TRUE;
}

/* the hero's keys for the directions of a terminal's arrow keys */
static void
arrow_keys(char *keys)
{
    static const int dirs[] = { DIR_N, DIR_S, DIR_E, DIR_W };
    int i;

    for (i = 0; i < SIZE(dirs); ++i) {
        keys[i] = cmd_from_dir(dirs[i], MV_WALK);
        /* something that needs no quoting in JSON */
        if (!letter(keys[i]) && !digit(keys[i])) {
            Strcpy(keys, "kjlh");
            return;
        }
    }
    keys[i] = '\0';
}

/* The only place where the game waits.  Returns the active hero's next byte
   of input, or EOF if what asks for it should be cancelled. */
static int
hero_wait(void)
{
    struct hero_slot *slot = &slots[gh.active_hero];
    boolean is_announced = FALSE,
            at_command = (program_state.input_state == commandInp);
    char msg[BUFSZ], arrows[5];
    int i;

    /* also what was printed before there was an interface: a process forked
       to compress a file would print it again */
    (void) fflush(stdout);
    for (i = 0; i < nslots; ++i)
        (void) fflush(slots[i].out);

    while (slot->nextkey == slot->nkeys) {
        if (program_state.done_hup || control_fd < 0 || is_hero_leaving()
            || (slot->is_auto && !(at_command && is_everyone_auto())))
            return EOF;
        if (!is_announced) {
            arrow_keys(arrows);
            Snprintf(msg, sizeof msg,
                     "{\"type\":\"waiting\",\"hero\":%d,\"at\":\"%s\","
                     "\"turn\":%ld,\"attacked\":%s,\"arrows\":\"%s\"}\n",
                     gh.active_hero,
                     at_command ? "command" : "prompt",
                     svm.moves, slot->was_attacked ? "true" : "false", arrows);
            slot->was_attacked = FALSE;
            control_send(msg);
            is_announced = TRUE;
        }
        server_poll(slot, -1);
    }
    return (int) (uchar) slot->keys[slot->nextkey++];
}

/* tgetch() for the tty interface */
int
hero_getch(void)
{
    int c;

    if (!is_hero_server)
        return getchar();
    c = hero_wait();
    return (c == EOF) ? '\033' : c;
}

/* at the command prompt: does the active hero pass their turn because they
   are played automatically? */
boolean
hero_is_auto(void)
{
    if (!is_hero_server)
        return FALSE;
    /* notice when that ends */
    server_poll((struct hero_slot *) 0, 0);
    return (slots[gh.active_hero].is_auto && !is_everyone_auto()
            && !program_state.done_hup);
}

/* does nobody answer the active hero's questions? */
boolean
is_hero_unattended(void)
{
    if (!is_hero_server)
        return FALSE;
    server_poll((struct hero_slot *) 0, 0);
    return (slots[gh.active_hero].is_auto || control_fd < 0
            || program_state.done_hup);
}

static void
aside_send(int i, boolean on)
{
    char msg[BUFSZ];

    Snprintf(msg, sizeof msg, "{\"type\":\"aside\",\"hero\":%d,\"on\":%s}\n",
             i, on ? "true" : "false");
    control_send(msg);
}

/* heroes whose players have gone are set aside, and those whose players are
   here again return */
static void
away_heroes(void)
{
    struct hero_slot *slot;
    int i, was_active = gh.active_hero;
    boolean has_changed = FALSE;

    for (i = 0; i < nslots; ++i) {
        slot = &slots[i];
        if (!is_hero_playing(i) || is_hero_aside(i) == slot->is_away)
            continue;
        if (!slot->is_away) {
            if (hero_return(i)) {
                slot->nkeys = slot->nextkey = 0; /* typed meanwhile */
                aside_send(i, FALSE);
                has_changed = TRUE;
            }
            continue;
        }
        if (slot->calm_since >= 0) {
            hero_switch(i);
            if (is_hero_threatened())
                slot->calm_since = svm.moves;
        }
        if (svm.moves - slot->calm_since >= CALM_TURNS && hero_set_aside(i)) {
            aside_send(i, TRUE);
            has_changed = TRUE;
        }
    }
    if (is_hero_present(was_active))
        hero_switch(was_active);
    if (has_changed)
        is_save_due = TRUE;
}

/* what the host wants, and what has to be done now and then; between the
   actions of heroes and monsters */
void
herosrv_between_rounds(void)
{
    server_poll((struct hero_slot *) 0, 0);
    if (program_state.done_hup)
        return; /* hero_loop_top() saves the game */
#ifdef NH_TESTSEED
    testseed_away();
#endif
    if (nslots > 1)
        away_heroes();
    if (svm.moves - last_save
        >= (is_save_due ? SAVE_INTERVAL_LEVEL : SAVE_INTERVAL)) {
        last_save = svm.moves; /* if it doesn't work now, try again later */
        is_save_due = FALSE;
        (void) server_save();
    }
}

/* a new saved game is complete */
void
herosrv_saved(void)
{
    char msg[BUFSZ];

    Snprintf(msg, sizeof msg, "{\"type\":\"saved\",\"turn\":%ld}\n",
             svm.moves);
    control_send(msg);
}

/* the game is saved soon, but not in the middle of something */
void
herosrv_save_soon(void)
{
    is_save_due = TRUE;
}

/* the active hero has used the save command, but isn't alone */
void
herosrv_propose_save(void)
{
    char msg[BUFSZ];

    You("suggest that everyone stop for now.");
    Snprintf(msg, sizeof msg, "{\"type\":\"save\",\"hero\":%d}\n",
             gh.active_hero);
    control_send(msg);
}

/* save the game and exit at once; between actions only */
void
herosrv_stop(void)
{
    end_of_input();
    nh_terminate(EXIT_SUCCESS);
}

#ifdef NH_TESTSEED
/*
 * For tests: a second kind of interface, which writes a line of text for
 * whatever it is told and never asks for anything but commands.  It shows
 * that heroes in one game can have different kinds of interface, and that a
 * saved game doesn't care which.
 */
#define REC_HISTORY 20

static struct {
    char lines[REC_HISTORY][BUFSZ]; /* from the oldest */
    int count, next;
} rec_history[MAXHEROES];

static void
testseed_recorder(void)
{
    if (!slots[gh.active_hero].is_recorder)
        return;
    silent_windowprocs();
    windowprocs.win_create_nhwindow = rec_create_nhwindow;
    windowprocs.win_putstr = windowprocs.win_putmixed = rec_putstr;
    windowprocs.win_raw_print = windowprocs.win_raw_print_bold = rec_message;
    windowprocs.win_print_glyph = rec_print_glyph;
    windowprocs.win_add_menu = rec_add_menu;
    windowprocs.win_status_update = rec_status_update;
    windowprocs.win_nhgetch = hero_getch;
    windowprocs.win_nh_poskey = rec_nh_poskey;
    windowprocs.win_yn_function = rec_yn_function;
    windowprocs.win_getmsghistory = rec_getmsghistory;
    windowprocs.win_putmsghistory = rec_putmsghistory;
}

static void
rec_message(const char *text)
{
    char buf[BUFSZ];

    /* some of these begin or end with a newline */
    (void) strncpy(buf, text, sizeof buf - 1);
    buf[sizeof buf - 1] = '\0';
    (void) strNsubst(buf, "\n", "|", 0);
    fprintf(hero_output(), "text: %s\n", buf);
}

/* the type of a window is all that matters */
static winid
rec_create_nhwindow(int type)
{
    return (winid) type;
}

static void
rec_putstr(winid window, int attr UNUSED, const char *text)
{
    int i, h = gh.active_hero;

    if (window == NHW_MESSAGE) {
        if (rec_history[h].count == REC_HISTORY) {
            for (i = 1; i < REC_HISTORY; ++i)
                Strcpy(rec_history[h].lines[i - 1], rec_history[h].lines[i]);
            rec_history[h].count--;
        }
        (void) strncpy(rec_history[h].lines[rec_history[h].count++], text,
                       BUFSZ - 1); /* ends with '\0' as in the beginning */
    }
    fprintf(hero_output(), "%s: %s\n",
            (window == NHW_MESSAGE) ? "message" : "text", text);
}

static void
rec_print_glyph(
    winid window UNUSED,
    coordxy x, coordxy y,
    const glyph_info *glyphinfo,
    const glyph_info *bkglyphinfo UNUSED)
{
    fprintf(hero_output(), "map: %d %d %c\n", x, y, glyphinfo->ttychar);
}

static void
rec_add_menu(
    winid window UNUSED,
    const glyph_info *glyphinfo UNUSED,
    const anything *identifier UNUSED,
    char sel UNUSED,
    char grpsel UNUSED,
    int attr UNUSED,
    int clr UNUSED,
    const char *text,
    unsigned int itemflags UNUSED)
{
    fprintf(hero_output(), "menu: %s\n", text);
}

static void
rec_status_update(
    int field,
    genericptr_t ptr,
    int chg UNUSED, int percent UNUSED,
    int color UNUSED,
    unsigned long *colormasks UNUSED)
{
    if (field >= 0 && field != BL_CONDITION)
        fprintf(hero_output(), "status: %d %s\n", field, (char *) ptr);
}

static int
rec_nh_poskey(coordxy *x UNUSED, coordxy *y UNUSED, int *mod UNUSED)
{
    return hero_getch();
}

/* nobody reads the question */
static char
rec_yn_function(const char *query, const char *resp UNUSED, char def)
{
    fprintf(hero_output(), "question: %s\n", query);
    return def ? def : '\033';
}

static char *
rec_getmsghistory(boolean init)
{
    int h = gh.active_hero;

    if (init)
        rec_history[h].next = 0;
    return (rec_history[h].next < rec_history[h].count)
               ? rec_history[h].lines[rec_history[h].next++]
               : (char *) 0;
}

static void
rec_putmsghistory(const char *text, boolean is_restoring)
{
    if (text && is_restoring)
        fprintf(hero_output(), "history: %s\n", text);
    if (text && !is_restoring)
        rec_putstr(NHW_MESSAGE, 0, text);
}

/* for tests: NH_TESTSAVE is the turn in which the game is saved and ends,
   and with NH_TESTAWAY players come and go */
static void
testseed_away(void)
{
    static long save_turn = -1L;
    static boolean has_absences = FALSE;
    const char *value;
    int i;

    if (save_turn < 0) {
        value = getenv("NH_TESTSAVE");
        save_turn = value ? atol(value) : 0L;
        has_absences = getenv("NH_TESTAWAY") != 0;
    }
    if (has_absences && nslots > 1 && !rn2(30)) {
        i = rn2(nslots);
        slots[i].is_away = !slots[i].is_away;
        slots[i].calm_since = -CALM_TURNS;
    }
    if (save_turn && svm.moves >= save_turn)
        herosrv_stop();
}
#endif /* NH_TESTSEED */

#endif /* HERO_SERVER */

/*herosrv.c*/
