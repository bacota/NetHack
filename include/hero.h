/* NetHack 5.0 hero.h */
/* NetHack may be freely redistributed.  See license for details. */

#ifndef HERO_H
#define HERO_H

/*
 * Several heroes in one game; see DEVEL/multihero-plan.md and hero.c.
 *
 * 'u', 'gy.youmonst', 'gi.invent' and everything else that describes "the"
 * hero always belong to the active hero.  The others are parked.
 */

#ifndef MAXHEROES
#define MAXHEROES 6
#endif

/* called for each variable that belongs to the hero */
typedef void (*hero_state_fn)(genericptr_t, size_t);

/* the type of go.occupation */
typedef int (*occupation_fn)(void);

/* for the xxx_hero_state(fn) functions, which name such variables */
#define HERO_STATE(var) (*fn)((genericptr_t) &(var), sizeof (var))

/* the same for the xxx_level_state(fn) functions and the level in memory */
#define LEVEL_STATE(var) (*fn)((genericptr_t) &(var), sizeof (var))

/* a variable of some hero, active or parked: HERO(i, struct you, u).uhp */
#define HERO(i, type, var) \
    (*(type *) hero_state_ptr(i, (genericptr_t) &(var)))

/* something happens to another hero during the turn of the active one or of
   a monster: hero_visit() makes them active, and hero_visit_end() goes back */
struct hero_visit {
    int from;
    boolean was_moving, was_notonhead;
    coord was_bhitpos;
};

/* for something that is done for every hero still in the game, in order;
   leaves the last one active, so hero_switch() back afterwards.  With one
   hero it does nothing but run the statement once. */
#define for_each_hero(i) \
    for ((i) = next_hero(-1); (i) >= 0; (i) = next_hero(i))

/* the same for the heroes on the level of the active one.  Nothing in the
   loop may take a hero to another level. */
#define for_each_hero_here(i) \
    for ((i) = next_hero_here(-1); (i) >= 0; (i) = next_hero_here(i))

/* what a hero remembers of a level */
struct level_memory {
    struct level_memory *next;
    int ledger;
    int glyph[COLNO][ROWNO];
    uchar seenv[COLNO][ROWNO];
    uchar waslit[COLNO][ROWNO];
    schar lastseentyp[COLNO][ROWNO];
};

/* What a saved game with several heroes, or of a server, says about each of
   them besides the variables that every saved game has. */
struct hero_extra {
    boolean is_gone;
    boolean is_aside;           /* see hero_set_aside() */
    long aside_since;
    coordxy aside_x, aside_y;
    unsigned m_id;              /* gy.youmonst.m_id */
    unsigned ball_id, chain_id; /* if they lie on the floor */
    /* a save has to be possible while a hero can't act */
    int helpless;               /* gm.multi if negative */
    int afternmv;               /* a number in helpless_ends[] */
    char reason[BUFSZ], nomovemsg[BUFSZ];
    aligntyp p_aligntyp;        /* for prayer_done() */
    int p_trouble, p_type;
    unsigned stealoid, stealmid; /* for stealarm() */
    short corpsenm_digested;    /* for Finish_digestion() */
    uchar vanquished[NUMMONS];
};

/* is this the game of a server?  See sys/unix/herosrv.c */
#ifndef HERO_SERVER
#define is_hero_server FALSE
#define hero_attacked() /*empty*/
#define hero_is_auto() FALSE
#define is_hero_unattended() FALSE
#endif

#endif /* HERO_H */
