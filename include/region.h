/* $NHDT-Header: NetHack 5.0 region.h 2026/06/20_22:26:43 NetHack-5.0:1.23 $ */
/* Copyright (c) 1996 by Jean-Christophe Collet                   */
/* NetHack may be freely redistributed.  See license for details. */

#ifndef REGION_H
#define REGION_H

/* generic callback function */

typedef boolean (*callback_proc)(genericptr_t, genericptr_t);

/*
 * player_flags:  one bit for each hero who is inside, bit 0 for the first
 * hero and bits 2 and up for the others; bit 1 if no hero has caused the
 * region, otherwise bits 24 and up are the number of the hero who did.  In
 * a game with one hero only bits 0 and 1 are ever set.
 */
#define REG_INSIDE_BIT(i) ((i) ? (0x02U << (i)) : 0x01U)
#define REG_HERO_INSIDE REG_INSIDE_BIT(gh.active_hero)
#define REG_NOT_HEROS 0x02U
#define REG_CULPRIT_SHIFT 24
#define REG_CULPRIT (0xffU << REG_CULPRIT_SHIFT)
#define hero_inside(r) (((r)->player_flags & REG_HERO_INSIDE) != 0U)
#define heros_fault(r) (!((r)->player_flags & REG_NOT_HEROS))
#define region_culprit(r) ((int) ((r)->player_flags >> REG_CULPRIT_SHIFT))
#define set_hero_inside(r) ((r)->player_flags |= REG_HERO_INSIDE)
#define set_region_hero(r, i) ((r)->player_flags |= REG_INSIDE_BIT(i))
#define clear_hero_inside(r) ((r)->player_flags &= ~REG_HERO_INSIDE)
#define set_heros_fault(r) \
    ((r)->player_flags = ((r)->player_flags & ~(REG_NOT_HEROS | REG_CULPRIT)) \
                         | ((unsigned) gh.active_hero << REG_CULPRIT_SHIFT))
#define clear_heros_fault(r) \
    ((r)->player_flags = ((r)->player_flags & ~REG_CULPRIT) | REG_NOT_HEROS)
/* no hero is inside, or has caused it */
#define clear_region_heroes(r) ((r)->player_flags = REG_NOT_HEROS)

/*
 * Note: if you change the size/type of any of the fields below,
 *       or add any/remove any fields, you must update the
 *       bwrite() calls in save_regions(), and the
 *       mread() calls in rest_regions() in src/region.c
 *       to reflect the changes.
 */

typedef struct {
    NhRect bounding_box;   /* Bounding box of the region */
    NhRect *rects;         /* Rectangles composing the region */
    short nrects;          /* Number of rectangles  */
    boolean attach_2_u;    /* Region attached to player ? */
    unsigned attach_2_m;   /* Region attached to monster ? */
    /*struct obj *attach_2_o;*/ /* Region attached to object ? UNUSED YET */
    const char *enter_msg; /* Message when entering */
    const char *leave_msg; /* Message when leaving */
    long ttl;              /* Time to live. -1 is forever */
    short expire_f;        /* Function to call when region's ttl expire */
    short can_enter_f;     /* Function to call to check whether the player
                            * can, or can not, enter the region */
    short enter_f;         /* Function to call when the player enters*/
    short can_leave_f;     /* Function to call to check whether the player
                            * can, or can not, leave the region */
    short leave_f;         /* Function to call when the player leaves */
    short inside_f;        /* Function to call every turn if player's inside */
    unsigned player_flags; /* (see above) */
    unsigned *monsters;    /* Monsters currently inside this region */
    short n_monst;         /* Number of monsters inside this region */
    short max_monst;       /* Maximum number of monsters that can be
                            * listed without having to grow the array */
#define MONST_INC 5

    /* Should probably do the same thing about objects */

    boolean visible;       /* Is the region visible? */
    int glyph;             /* Which glyph to use if visible */
    anything arg;          /* Optional user argument (Ex: strength of
                            * force field, damage of a fire zone, ...*/
} NhRegion;

#endif /* REGION_H */
