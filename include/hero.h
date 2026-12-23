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

/* for the xxx_hero_state(fn) functions, which name such variables */
#define HERO_STATE(var) (*fn)((genericptr_t) &(var), sizeof (var))

/* a variable of some hero, active or parked: HERO(i, struct you, u).uhp */
#define HERO(i, type, var) \
    (*(type *) hero_state_ptr(i, (genericptr_t) &(var)))

/* for something that is done for every hero, in order; leaves the last one
   active, so hero_switch() back afterwards.  With one hero it does nothing
   but run the statement once. */
#define for_each_hero(i) \
    for ((i) = 0; (i) < gh.nheroes && (hero_switch(i), TRUE); ++(i))

/* is this the game of a server?  See sys/unix/herosrv.c */
#ifndef HERO_SERVER
#define is_hero_server FALSE
#define hero_attacked() /*empty*/
#define hero_is_auto() FALSE
#endif

#endif /* HERO_H */
