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
 * and then for each hero
 *      hero FD
 *      name NAME       (letters and digits)
 *      role ROLE  race RACE  gender GENDER  align ALIGNMENT
 *                      (one per line; what's missing is left to chance)
 *      size ROWS COLS
 *      option TEXT     (as many as needed; see allowed_options[])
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
 *      {"type":"error","text":"..."}
 *              the game can't start
 * and the host sends words:
 *      auto N 1        play hero N automatically: prompts are cancelled and
 *                      turns are passed; but when that is so for every hero,
 *                      the game waits at the command prompt, because without
 *                      anybody to wait for they would starve in a second
 *      auto N 0        stop doing so
 *      save            save the game and exit, as soon as possible
 * The game does the same as for "save" when the channel is closed.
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
};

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

boolean is_hero_server = FALSE;

static struct hero_slot slots[MAXHEROES];
static int nslots = 0;
static int control_fd = -1;
static char control_buf[256];
static int control_len = 0;
static boolean is_debug_game = FALSE;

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
    } else if (!strcmp(line, "option")) {
        size_t oldlen = slot->options ? strlen(slot->options) : 0;
        char *joined = (char *) alloc((unsigned) (oldlen + strlen(value)
                                                  + 2));

        Sprintf(joined, "%s%s\n", oldlen ? slot->options : "", value);
        if (slot->options)
            free((genericptr_t) slot->options);
        slot->options = joined;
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
}

/* options and windows of the heroes after the first, for whom main() does
   the same */
void
herosrv_other_heroes(void)
{
    int i;

    for (i = 1; i < nslots; ++i) {
        hero_switch(i);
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
    if (is_hero_server)
        slots[gh.active_hero].was_attacked = TRUE;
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

#endif /* HERO_SERVER */

/*herosrv.c*/
