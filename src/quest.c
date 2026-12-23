/* $NHDT-Header: NetHack 5.0 quest.c 2026/06/20_22:26:43 NetHack-5.0:1.50 $ */
/*      Copyright 1991, M. Stephenson             */
/* NetHack may be freely redistributed.  See license for details. */

#include "hack.h"

/*  quest dungeon branch routines. */

#include "quest.h"

#define Not_firsttime (on_level(&u.uz0, &u.uz))
#define Qstat(x) (svq.quest_status.x)
#define nquests (svd.dungeon_topology.d_nquests)
#define quests (svd.dungeon_topology.d_quests)

staticfn void on_start(void);
staticfn void on_locate(void);
staticfn void on_goal(void);
staticfn boolean not_capable(void);
staticfn int is_pure(boolean);
staticfn void expulsion(boolean);
staticfn void chat_with_leader(struct monst *);
staticfn void chat_with_nemesis(void);
staticfn void chat_with_guardian(void);
staticfn void prisoner_speaks(struct monst *);
staticfn boolean is_quest_stranger(struct monst *) NONNULLARG1;

/* the quest that a dungeon belongs to; Null if it is no quest */
struct role_quest *
quest_of_dungeon(xint16 dnum)
{
    int i;

    for (i = 0; i < nquests; ++i)
        if (quests[i].dnum == dnum)
            return &quests[i];
    return (struct role_quest *) 0;
}

/* the quest for the active hero's role */
struct role_quest *
own_quest(void)
{
    int i;

    for (i = 1; i < nquests; ++i)
        if (roles[quests[i].role].mnum == gu.urole.mnum)
            return &quests[i];
    return &quests[0];
}

/* the quest that the active hero is in, or else their own */
struct role_quest *
current_quest(void)
{
    struct role_quest *quest = quest_of_dungeon(u.uz.dnum);

    return quest ? quest : own_quest();
}

/* is the active hero in the quest of another role?  Nobody there expects
   anything of them, and they can't get past the first level. */
boolean
is_quest_visitor(void)
{
    return (boolean) (In_quest(&u.uz) && current_quest() != own_quest());
}

/* the role that a quest is for */
const struct Role *
quest_role(struct role_quest *quest)
{
    /* roles[] lacks what role_init() has filled in */
    return (quest == own_quest()) ? &gu.urole : &roles[quest->role];
}

/* the quest whose leader, nemesis or guardians are of type 'mndx'; the
   current one if more than one has them */
struct role_quest *
quest_with_monster(int msound, int mndx)
{
    struct role_quest *quest = current_quest();
    const struct Role *role;
    int i;

    for (i = -1; i < nquests; ++i) {
        if (i >= 0)
            quest = &quests[i];
        role = &roles[quest->role];
        if (mndx == ((msound == MS_LEADER) ? role->ldrnum
                     : (msound == MS_NEMESIS) ? role->neminum
                       : role->guardnum))
            return quest;
    }
    return (struct role_quest *) 0;
}

/* the quest that a monster is the leader of, whatever they look like */
struct role_quest *
quest_led_by(struct monst *mtmp)
{
    int i;

    for (i = 0; i < nquests; ++i)
        if (mtmp->m_id == quests[i].leader_m_id)
            return &quests[i];
    return (struct role_quest *) 0;
}

boolean
is_quest_leader(struct monst *mtmp)
{
    return (boolean) (quest_led_by(mtmp) != 0);
}

boolean
is_own_quest_leader(struct monst *mtmp)
{
    return (boolean) (mtmp->m_id == own_quest()->leader_m_id);
}

/* the types of leader and nemesis become what they are in this game */
void
quest_leader_setup(struct role_quest *quest)
{
    struct permonst *pm = &mons[roles[quest->role].ldrnum];

    pm->msound = MS_LEADER;
    pm->mflags2 |= (M2_PEACEFUL);
    pm->mflags3 |= M3_CLOSE;
    pm->maligntyp = quest->align * 3;
}

void
quest_nemesis_setup(struct role_quest *quest)
{
    struct permonst *pm = &mons[roles[quest->role].neminum];

    pm->msound = MS_NEMESIS;
    pm->mflags2 &= ~(M2_PEACEFUL);
    pm->mflags2 |= (M2_NASTY | M2_STALK | M2_HOSTILE);
    pm->mflags3 &= ~(M3_CLOSE);
    pm->mflags3 |= M3_WANTSARTI | M3_WAITFORU;
}

/* The Master of Thieves leads the quest of the Rogues and is the nemesis of
   the Tourists.  With both roles in one game, it depends on the level which
   of them he is: the nemesis in the Tourists' quest, and the leader elsewhere.
   Called when another level becomes the one in memory. */
void
quest_level_setup(void)
{
    const struct Role *role;
    int i, j;

    for (i = 0; i < nquests; ++i)
        for (j = 0; j < nquests; ++j) {
            role = &roles[quests[j].role];
            if (role->ldrnum != roles[quests[i].role].neminum)
                continue;
            reset_permonst(role->ldrnum);
            if (u.uz.dnum == quests[i].dnum)
                quest_nemesis_setup(&quests[i]);
            else
                quest_leader_setup(&quests[j]);
        }
}

/* may a level that is being made have a unique monster though there has been
   one already?  See quest_level_setup(). */
boolean
quest_needs_monster(int mndx)
{
    struct role_quest *quest = quest_of_dungeon(u.uz.dnum);

    return (boolean) (nquests > 1 && quest && gi.in_mklev
                      && ((Is_qstart(&u.uz)
                           && mndx == roles[quest->role].ldrnum)
                          || (Is_nemesis(&u.uz)
                              && mndx == roles[quest->role].neminum)));
}

/* the way into a quest; 'end2' is in the quest */
branch *
quest_branch(struct role_quest *quest)
{
    return dungeon_branch(svd.dungeons[quest->dnum].dname);
}

/* is the active hero on the level where one can enter their quest? */
boolean
at_quest_entrance(void)
{
    return on_level(&u.uz, &quest_branch(own_quest())->end1);
}

staticfn void
on_start(void)
{
    if (!Qstat(first_start)) {
        qt_pager("firsttime");
        Qstat(first_start) = TRUE;
    } else if ((u.uz0.dnum != u.uz.dnum) || (u.uz0.dlevel < u.uz.dlevel)) {
        if (Qstat(not_ready) <= 2)
            qt_pager("nexttime");
        else
            qt_pager("othertime");
    }
}

staticfn void
on_locate(void)
{
    /* the locate messages are phrased in a manner such that they only
       make sense when arriving on the level from above */
    boolean from_above = (u.uz0.dlevel < u.uz.dlevel);

    if (own_quest()->killed_nemesis) {
        return;
    } else if (!Qstat(first_locate)) {
        if (from_above)
            qt_pager("locate_first");
        /* if we've arrived from below this will be a lie, but there won't
           be any point in delivering the message upon a return visit from
           above later since the level has now been seen */
        Qstat(first_locate) = TRUE;
    } else {
        if (from_above)
            qt_pager("locate_next");
    }
}

staticfn void
on_goal(void)
{
    if (own_quest()->killed_nemesis) {
        return;
    } else if (!Qstat(made_goal)) {
        qt_pager("goal_first");
        Qstat(made_goal) = 1;
    } else {
        /*
         * Some QT_NEXTGOAL messages reference the quest artifact;
         * find out if it is still present.  If not, request an
         * alternate message (qt_pager() will revert to delivery
         * of QT_NEXTGOAL if current role doesn't have QT_ALTGOAL).
         * Note: if hero is already carrying it, it is treated as
         * being absent from the level for quest message purposes.
         */
        unsigned whichobjchains = ((1 << OBJ_FLOOR)
                                   | (1 << OBJ_MINVENT)
                                   | (1 << OBJ_BURIED));
        struct obj *qarti = find_quest_artifact(whichobjchains);

        qt_pager(qarti ? "goal_next" : "goal_alt");
        if (Qstat(made_goal) < 7)
            Qstat(made_goal)++;
    }
}

void
onquest(void)
{
    if (is_quest_visitor()) {
        if (u.uz0.dnum != u.uz.dnum)
            You("have a feeling that somebody else is expected here.");
        return;
    }
    if (u.uevent.qcompleted || Not_firsttime)
        return;
    if (!Is_special(&u.uz))
        return;

    if (Is_qstart(&u.uz))
        on_start();
    else if (Is_qlocate(&u.uz))
        on_locate();
    else if (Is_nemesis(&u.uz))
        on_goal();
    return;
}

/* A nemesis has died.  All who have been after them and are here see it. */
void
nemdead(struct monst *mtmp)
{
    struct role_quest *quest = quest_with_monster(MS_NEMESIS,
                                                  monsndx(mtmp->data));
    int i, was_active = gh.active_hero;

    if (!quest)
        quest = own_quest(); /* only possible in wizard mode */
    if (quest->killed_nemesis)
        return;
    quest->killed_nemesis = TRUE;
    for_each_hero_here(i)
        if (own_quest() == quest)
            qt_pager("killed_nemesis");
    hero_switch(was_active);
}

/* the active hero has killed a leader, or somebody else has */
void
leaddead(struct monst *mtmp)
{
    struct role_quest *quest = quest_with_monster(MS_LEADER,
                                                  monsndx(mtmp->data));

    if (!quest)
        quest = own_quest(); /* only possible in wizard mode */
    quest->killed_leader = TRUE;
    if (quest == own_quest() && !Qstat(killed_leader)) {
        Qstat(killed_leader) = TRUE;
        /* TODO: qt_pager("killed_leader"); ? */
    }
}

void
artitouch(struct obj *obj)
{
    if (!Qstat(touched_artifact)) {
        /* in case we haven't seen the item yet (ie, currently blinded),
           this quest message describes it by name so mark it as seen */
        observe_object(obj);
        /* only give this message once */
        Qstat(touched_artifact) = TRUE;
        qt_pager("gotit");
        exercise(A_WIS, TRUE);
    }
}

/* external hook for do.c (level change check) */
boolean
ok_to_quest(void)
{
    if (is_quest_visitor())
        return FALSE;
    return (boolean) (((Qstat(got_quest) || Qstat(got_thanks))
                       && is_pure(FALSE) > 0) || own_quest()->killed_leader);
}

staticfn boolean
not_capable(void)
{
    return (boolean) (u.ulevel < MIN_QUEST_LEVEL);
}

staticfn int
is_pure(boolean talk)
{
    int purity;
    aligntyp original_alignment = u.ualignbase[A_ORIGINAL];

    if (wizard && talk) {
        if (u.ualign.type != original_alignment) {
            You("are currently %s instead of %s.", align_str(u.ualign.type),
                align_str(original_alignment));
        } else if (u.ualignbase[A_CURRENT] != original_alignment) {
            You("have converted.");
        } else if (u.ualign.record < MIN_QUEST_ALIGN) {
            You("are currently %d and require %d.", u.ualign.record,
                MIN_QUEST_ALIGN);
            if (yn_function("adjust?", (char *) 0, 'y', TRUE) == 'y')
                u.ualign.record = MIN_QUEST_ALIGN;
        }
    }
    purity = (u.ualign.record >= MIN_QUEST_ALIGN
              && u.ualign.type == original_alignment
              && u.ualignbase[A_CURRENT] == original_alignment)
                 ? 1
                 : (u.ualignbase[A_CURRENT] != original_alignment) ? -1 : 0;
    return purity;
}

/*
 * Expel the player to the stairs on the parent of the quest dungeon.
 *
 * This assumes that the hero is currently _in_ the quest dungeon and that
 * there is a single branch to and from it.
 */
staticfn void
expulsion(boolean seal)
{
    branch *br;
    d_level *dest;
    struct trap *t;
    int portal_flag = u.uevent.qexpelled ? UTOTYPE_NONE : UTOTYPE_PORTAL;

    br = quest_branch(current_quest());
    dest = (br->end1.dnum == u.uz.dnum) ? &br->end2 : &br->end1;
    if (seal)
        portal_flag |= UTOTYPE_RMPORTAL;
    nomul(0); /* stop running */
    schedule_goto(dest, portal_flag, (char *) 0, (char *) 0);
    if (seal) { /* remove the portal to the quest - sealing it off */
        int reexpelled = u.uevent.qexpelled;

        u.uevent.qexpelled = 1;
        remdun_mapseen(quest_dnum);
        /* Delete the near portal now; the far (main dungeon side)
           portal will be deleted as part of arrival on that level.
           If monster movement is in progress, any who haven't moved
           yet will now miss out on a chance to wander through it... */
        for (t = gf.ftrap; t; t = t->ntrap)
            if (t->ttyp == MAGIC_PORTAL)
                break;
        if (t)
            deltrap(t); /* (display might be briefly out of sync) */
        else if (!reexpelled)
            impossible("quest portal already gone?");
    }
}

/* Either you've returned to quest leader while carrying the quest
   artifact or you've just thrown it to/at him or her.  If quest
   completion text hasn't been given yet, give it now.  Otherwise
   give another message about the character keeping the artifact
   and using the magic portal to return to the dungeon.  Also called
   if hero throws or kicks an invocation item (probably the Bell)
   at the leader. */
void
finish_quest(struct obj *obj) /* quest artifact or thrown unique item or faux
                               * AoY; possibly null if carrying the Amulet */
{
    struct obj *otmp;

    if (obj && !is_quest_artifact(obj)) {
        /* tossed an invocation item (or [fake] AoY) at the quest leader */
        if (Deaf)
            return; /* optional (unlike quest completion) so skip if deaf */
        /* do ID first so that the message identifying the item will refer to
           it by name (and so justify the ID we already gave...) */
        fully_identify_obj(obj);
        /* update_inventory() is not necessary or helpful here because item
           was thrown, so isn't currently in inventory anyway */
        if (obj->otyp == AMULET_OF_YENDOR) {
            qt_pager("hasamulet");
        } else if (obj->otyp == FAKE_AMULET_OF_YENDOR) {
            verbalize(
      "Sorry to say, this is a mere imitation of the true Amulet of Yendor.");
        } else {
            verbalize("Ah, I see you've found %s.", the(xname(obj)));
        }
        return;
    }

    if (u.uhave.amulet) {
        /* has the amulet in inventory -- most likely the player has already
           completed the quest and stopped in on her way back up, but it's not
           impossible to have gotten the amulet before formally presenting the
           quest artifact to the leader. */
        qt_pager("hasamulet");
        /* leader IDs the real amulet but ignores any fakes */
        if ((otmp = carrying(AMULET_OF_YENDOR)) != (struct obj *) 0) {
            fully_identify_obj(otmp);
            update_inventory();
        }
    } else {
        /* normal quest completion; threw artifact or walked up carrying it */
        qt_pager(!Qstat(got_thanks) ? "offeredit" : "offeredit2");
        /* should have obtained bell during quest;
           if not, suggest returning for it now */
        if ((otmp = carrying(BELL_OF_OPENING)) == 0)
            com_pager("quest_complete_no_bell");
    }
    Qstat(got_thanks) = TRUE;

    if (obj) {
        u.uevent.qcompleted = 1; /* you did it! */
        /* behave as if leader imparts sufficient info about the
           quest artifact */
        fully_identify_obj(obj);
        update_inventory();
    }
}

staticfn void
chat_with_leader(struct monst *mtmp)
{
    if (!mtmp->mpeaceful || Qstat(pissed_off))
        return;

    /*  Rule 0: Cheater checks. */
    if (u.uhave.questart && !Qstat(met_nemesis))
        Qstat(cheater) = TRUE;

    /*  It is possible for you to get the amulet without completing
     *  the quest.  If so, try to induce the player to quest.
     */
    if (Qstat(got_thanks)) {
        /* Rule 1: You've gone back with/without the amulet. */
        if (u.uhave.amulet)
            finish_quest((struct obj *) 0);

        /* Rule 2: You've gone back before going for the amulet. */
        else
            qt_pager("posthanks");

    /* Rule 3: You've got the artifact and are back to return it. */
    } else if (u.uhave.questart) {
        struct obj *otmp;

        for (otmp = gi.invent; otmp; otmp = otmp->nobj)
            if (is_quest_artifact(otmp))
                break;

        finish_quest(otmp);

    /* Rule 4: You haven't got the artifact yet. */
    } else if (Qstat(got_quest)) {
        qt_pager("encourage");

    /* Rule 5: You aren't yet acceptable - or are you? */
    } else {
        int purity = 0;

        if (!Qstat(met_leader)) {
            qt_pager("leader_first");
            Qstat(met_leader) = TRUE;
            Qstat(not_ready) = 0;
        } else
            qt_pager("leader_next");

        /* the quest leader might have passed through the portal into
           the regular dungeon; none of the remaining make sense there */
        if (!on_level(&u.uz, &qstart_level))
            return;

        if (not_capable()) {
            qt_pager("badlevel");
            exercise(A_WIS, TRUE);
            expulsion(FALSE);
        } else if ((purity = is_pure(TRUE)) < 0) {
            if (!Qstat(pissed_off)) {
                com_pager("banished");
                Qstat(pissed_off) = TRUE;
                expulsion(FALSE);

                /* being expelled is hardly an achievement but none of the
                   other livelog classifications fit */
                livelog_printf(LL_ACHIEVE,
                               "%s has expelled you from the quest",
                               noit_mon_nam(mtmp));
            }
        } else if (purity == 0) {
            qt_pager("badalign");
            Qstat(not_ready) = 1;
            exercise(A_WIS, TRUE);
            expulsion(FALSE);
        } else { /* You are worthy! */
            qt_pager("assignquest");
            exercise(A_WIS, TRUE);
            Qstat(got_quest) = TRUE;

            /* phrasing is a bit clumsy but allows #chronicle to provide a
               clue to players who are reaching the quest for first time;
               matters most for Home 1 that has stairs down which aren't
               easily found */
            livelog_printf(LL_ACHIEVE,
                     "%s has granted access to proceed deeper into the quest",
                           noit_mon_nam(mtmp));
        }
    }
}

void
leader_speaks(struct monst *mtmp)
{
    /* maybe you attacked leader? */
    if (!mtmp->mpeaceful) {
        if (!Qstat(pissed_off)) {
            /* again, don't end it permanently if the leader gets angry
             * since you're going to have to kill him to go questing... :)
             * ...but do only show this crap once. */
            qt_pager("leader_last");
        }
        Qstat(pissed_off) = TRUE;
        mtmp->mstrategy &= ~STRAT_WAITMASK; /* end the inaction */
    }
    /* the quest leader might have passed through the portal into the
       regular dungeon; if so, mustn't perform "backwards expulsion" */
    if (!on_level(&u.uz, &qstart_level))
        return;

    if (!Qstat(pissed_off))
        chat_with_leader(mtmp);
}

staticfn void
chat_with_nemesis(void)
{
    /*  The nemesis will do most of the talking, but... */
    qt_pager("discourage");
    if (!Qstat(met_nemesis))
        Qstat(met_nemesis++);
}

void
nemesis_speaks(void)
{
    if (!Qstat(in_battle)) {
        if (u.uhave.questart)
            qt_pager("nemesis_wantsit");
        else if (Qstat(made_goal) == 1 || !Qstat(met_nemesis))
            qt_pager("nemesis_first");
        else if (Qstat(made_goal) < 4)
            qt_pager("nemesis_next");
        else if (Qstat(made_goal) < 7)
            qt_pager("nemesis_other");
        else if (!rn2(5))
            qt_pager("discourage");
        if (Qstat(made_goal) < 7)
            Qstat(made_goal)++;
        Qstat(met_nemesis) = TRUE;
    } else /* he will spit out random maledictions */
        if (!rn2(5))
        qt_pager("discourage");
}

/* create cloud of stinking gas around dying nemesis */
void
nemesis_stinks(coordxy mx, coordxy my)
{
    boolean save_mon_moving = svc.context.mon_moving;

    /*
     * Some nemeses (determined by caller) release a cloud of noxious
     * gas when they die.  Don't make the hero be responsible for such
     * a cloud even if hero has just killed nemesis.
     */
    svc.context.mon_moving = TRUE;
    create_gas_cloud(mx, my, 5, 8);
    svc.context.mon_moving = save_mon_moving;
}

staticfn void
chat_with_guardian(void)
{
    /*  These guys/gals really don't have much to say... */
    if (u.uhave.questart && own_quest()->killed_nemesis)
        qt_pager("guardtalk_after");
    else
        qt_pager("guardtalk_before");
}

staticfn void
prisoner_speaks(struct monst *mtmp)
{
    if (mtmp->data == &mons[PM_PRISONER]
        && (mtmp->mstrategy & STRAT_WAITMASK)) {
        /* Awaken the prisoner */
        if (canseemon(mtmp))
            pline("%s speaks:", Monnam(mtmp));
        SetVoice(mtmp, 0, 80, 0);
        verbalize("I'm finally free!");
        mtmp->mstrategy &= ~STRAT_WAITMASK;
        mtmp->mpeaceful = 1;

        /* Your god is happy... */
        adjalign(3);

        /* ...But the guards are not */
        (void) angry_guards(FALSE);
    }
    return;
}

/* somebody of another role's quest, or a second one like them */
staticfn boolean
is_quest_stranger(struct monst *mtmp)
{
    int msound = mtmp->data->msound;

    if (gh.nheroes == 1)
        return FALSE;
    if (is_quest_leader(mtmp))
        return !is_own_quest_leader(mtmp);
    return ((msound == MS_LEADER || msound == MS_NEMESIS
             || msound == MS_GUARDIAN)
            && (msound == MS_LEADER
                || quest_with_monster(msound, monsndx(mtmp->data))
                   != own_quest()));
}

void
quest_chat(struct monst *mtmp)
{
    if (is_quest_stranger(mtmp)) {
        struct role_quest *quest = quest_led_by(mtmp);

        if (quest && mtmp->mpeaceful) {
            SetVoice(mtmp, 0, 80, 0);
            verbalize("It is %s that I am waiting for, not you.",
                      an(roles[quest->role].name.m));
        } else {
            pline("%s has nothing to say to you.", Monnam(mtmp));
        }
        return;
    }
    if (is_own_quest_leader(mtmp)) {
        chat_with_leader(mtmp);
        /* leader might have become pissed during the chat */
        if (Qstat(pissed_off))
            setmangry(mtmp, FALSE);
        return;
    }
    switch (mtmp->data->msound) {
    case MS_NEMESIS:
        chat_with_nemesis();
        break;
    case MS_GUARDIAN:
        chat_with_guardian();
        break;
    default:
        impossible("quest_chat: Unknown quest character %s.", mon_nam(mtmp));
    }
}

void
quest_talk(struct monst *mtmp)
{
    if (is_quest_stranger(mtmp))
        return;
    if (is_own_quest_leader(mtmp)) {
        leader_speaks(mtmp);
        return;
    }
    switch (mtmp->data->msound) {
    case MS_NEMESIS:
        nemesis_speaks();
        break;
    case MS_DJINNI:
        prisoner_speaks(mtmp);
        break;
    default:
        break;
    }
}

void
quest_stat_check(struct monst *mtmp)
{
    if (mtmp->data->msound == MS_NEMESIS)
        Qstat(in_battle) = (!helpless(mtmp) && monnear(mtmp, u.ux, u.uy));
}

#undef Not_firsttime
#undef Qstat
#undef nquests
#undef quests

/*quest.c*/
