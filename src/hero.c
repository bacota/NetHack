/* NetHack 5.0 hero.c */
/* NetHack may be freely redistributed.  See license for details. */

#include "hack.h"

/*
 * Several heroes in one game.
 *
 * Nearly all of the game takes it for granted that there is one hero, whose
 * state is in 'u' and in some hundred other variables.  That stays true: they
 * hold the state of the active hero.  The other heroes are parked, which
 * means that their values of the same variables are kept in memory
 * allocated here.  hero_switch() exchanges one hero for another.
 *
 * So every variable in the program belongs to one of these classes:
 *
 *  hero     Exchanged by hero_switch().  Listed in core_hero_state(), below,
 *           if the variable is global, or in the xxx_hero_state() function
 *           at the end of xxx.c if it is local to that file.  Variables that
 *           mix hero and game data are exchanged too, and the game's part
 *           is then carried over (see game_part_save()).  Some arrays hold
 *           both kinds in each element; for those only the hero's fields are
 *           exchanged (see struct type_knowledge).
 *  level    About the level in memory: svl.level except for what the hero
 *           remembers of it (see struct level_memory), and all else that
 *           savelev() writes; also viz_clear, left_ptrs and right_ptrs in
 *           vision.c, which are derived from it.
 *  game     One for all heroes.
 *  scratch  Only has a meaning while some function is running, and heroes
 *           aren't exchanged in the middle of that function.
 *
 * Variables in the structures of decl.h that are not mentioned below:
 *
 *  ga  game:    animal_list*, amulets, active_soundlib, havestate
 *      scratch: already_found_flag, at_ladder, abort_looting, auto_credit,
 *               acid_ctx, A_first_hint, A_second_hint
 *  gb  level:   billobjs, bughack
 *      game:    bones
 *      scratch: bhitpos, buzzer, bucx_filter
 *  gc  game:    chosen_windowtype, catmore, crash_*, cmdline_*,
 *               config_section_*, chosen_symset_*, chosen_soundlib,
 *               converted_savefile_loaded
 *      scratch: current_wand, current_container, class_filter, cvt_buf,
 *               coder, corpsenm_digested
 *  gd  level:   doorindex
 *      game:    deferred_showpaths*, disable_glyphname_hash_indices_prefill
 *      scratch: did_dig_msg, disintegested, distantname, decor_*_override
 *  ge  level:   ebubbles
 *      game:    early_raw_messages
 *  gf  level:   ftrap
 *      game:    fqn_prefix, ffruit, false_rumor_*
 *      scratch: far_noise
 *  gg  game:    gamelog, gems, gmst_* (only for the tutorial)
 *      scratch: gloc_*, gtyp, gx, gy, gate_str, gas_cloud_*
 *  gh  game:    hname, hackdir
 *  gi  game:    id_map
 *      scratch: in_mklev, in_steed_dismounting, initial_don, invbuf*,
 *               itermonarr, in_mk_themerooms
 *  gj  scratch: jumping_is_magic
 *  gk  scratch: kickedobj, known
 *  gl  level:   light_base, lregions, lev_message
 *      game:    locknum, lockptr, lock, luathemes, lua*, loglua,
 *               lusername*, levels
 *      scratch: last_hider, looseball, loosechain, launchplace
 *  gm  game:    migrating_objs, migrating_mons, mrank_sz
 *      level:   max_regions, min_r*, max_r*, made_branch
 *      scratch: m_shot, mrg_to_wielded, mydogs, maploc, mswallower,
 *               mhitu_dieroll, mkcorpstat_norevive, mesg_given, mtarget,
 *               marcher, m_using, m, mentioned_water
 *  gn  level:   nsubroom
 *      game:    nesting, no_sound_notified, no_terms, n_ids_mapped
 *      scratch: nowhere, noisetime, new_locations, n_loc_filled, notonhead,
 *               nambuf, num_lregions, nocreate
 *  go  game:    objs_deleted, oclass_prob_totals, oldfruit, oracle_flg
 *      scratch: occupants, otg_*, only, override_confirmation, obj_zapped
 *  gp  scratch: polearm_range_*, pline_flags, propellor, picked_filter,
 *               potion_*, poly_zapped, puzzling_*,
 *               perm_invent_toggling_direction
 *  gr  level:   r, regions
 *      game:    rip
 *      scratch: ransacked, role_pa, role_post_attribs, rfilter, repo
 *  gs  level:   stairs, smeq, subrooms
 *      game:    symset_list, symset_count, SAVEF, SAVEP, save_dlevel, seethru,
 *               stored_4bit_*
 *      scratch: spec_dbon_applies, stoned, symset_which_set, sortlootmode,
 *               skipdrin, somebody_can_move, save_menucolors,
 *               save_colorings, simple_options_help, sellobj_first,
 *               shop_filter, sex_change_ok, sell_response, sell_how
 *  gt  game:    timer_base, true_rumor_*
 *      scratch: tbx, tby, thrownobj, tmp_anything, travelmap, this_type,
 *               this_title, trapx, trapy, themeroom_failed, twohits,
 *               tallied_wish
 *  gu  game:    uplift_needed_rev0_to_rev1
 *  gv  scratch: valuables, vis, vamp_rise_msg, val_for_n_or_more,
 *               valid_menu_classes, voice
 *      level:   vault_x, vault_y
 *  gw  level:   wportal
 *      game:    warnsyms, wizkit
 *      scratch: warn_obj_cnt, wc, whitelist_shk
 *  gx  game:    x_maze_max
 *      scratch: xnamep, xstart, xsize
 *  gy  game:    y_maze_max
 *      scratch: you_buf, you_buf_siz, ystart, ysize
 *  gz  scratch: zombify, zap_oseen
 *  sv? level:   updest, dndest, doors*, rooms, nroom, n_regions, inv_pos,
 *               exclusion_zones, bbubbles, xmin, xmax, ymin, ymax, omoves
 *      game:    branches, bases, dungeons (but see dunlev_ureached below),
 *               dungeon_topology, hackpid, level_info, moves, mvitals,
 *               n_dgns, nhuuid, oracle_*, pl_fruit, sp_levchn, tune, timer_id, wreserve, wtreserved
 *
 * and variables in other files, unless they are constant or a buffer for the
 * result of a function:
 *
 *  game     artiexist (artifact.c), branch_id (dungeon.c),
 *           Schroedingers_cat (end.c), mclass_maxf, mongen_order (makemon.c),
 *           mons (monst.c), objects (but see struct type_knowledge),
 *           use_pline_handler (pline.c), questlua (questpgr.c),
 *           wish_history, wish_history_idx (zap.c), glyphnag,
 *           glyphname_hash_indices_* (glyphs.c), extcmdlist (cmd.c; the
 *           "autocomplete" setting changes it), glyphmap (display.c; it is
 *           the first hero's, see hero_glyphmap), obj_descr (objects.c),
 *           soundprocs, sounddir (sounds.c), everything in files.c,
 *           cfgfiles.c, nhlua.c, rnd.c, rumors.c, symbols.c and topten.c
 *           HE_resets_AS (wintty.c), and the escape sequences in termcap.c,
 *           because all terminals are of the same kind: hilites,
 *           dynamic_HIHE, tc_lcl_data, tty_standout_on, tty_standout_off,
 *           BC, CE, CL, HO, KE, KS, MB, MD, ME, MH, MR, SE, SO, TE, TI, UP,
 *           VE, VS, XD, ZH, ZR, nh_VE, nh_VI
 *  level    head_engr (engrave.c), wheads, wtails, wgrowtime (worm.c),
 *           hero_bubble, up (mkmaze.c), mktrap_err (mklev.c),
 *           lev, oldmoves (makemon.c), viz_clear_rows (vision.c)
 *  scratch  touch_blasted, nesting (artifact.c), bcrestriction (ball.c),
 *           status_hilite_str (botl.c), in_cls (display.c),
 *           Narmorpieces, Naccessories (do_wear.c), failed_arrivals (dog.c),
 *           getobj_else (eat.c), weightlist (hack.c), itermonarr (mon.c),
 *           mon_currwep (mhitu.c), in_pline (pline.c),
 *           drink_ok_extra (potion.c), turn_undead_* (pray.c),
 *           gremlins (read.c), credit_snap (shk.c), rect (rect.c),
 *           recursive_mine (trap.c), everything in sp_lev.c,
 *           initblstats, status_hilite_str_id (botl.c), last_c (cmd.c),
 *           dummytrap (detect.c), dummy (dogmove.c), aborting (end.c),
 *           getpos_* (getpos.c), to_custom_symbol_find (glyphs.c),
 *           safeq_xprn_ctx (invent.c), itermonsiz (mon.c), obufidx,
 *           xname_full, doname_full (objnam.c), bufidx (do_name.c),
 *           duplicate, using_alias, give_opt_msg,
 *           options_set_window_colors_flag (options.c),
 *           vmc_count (pickup.c), n_rects, rect_cnt (rect.c),
 *           selection_flood_check_func (selvar.c), save_tport (spell.c),
 *           start_col, start_row, step, varg, vis_func (vision.c),
 *           dumplog_*, previnterface_exit_nhwindows, winchoices (windows.c)
 *
 *           cbuf, erasing_tty_screen, in_sanity_check, obuf, once_only,
 *           resize_mesg (wintty.c), tcolorbuf, tbuf (termcap.c)
 *
 * A few that only space out messages stay with the game although they are
 * about the hero: msgmv (mon.c), do_not_annoy (mthrowu.c), pickmovetime
 * (shk.c), clockwise (uhitm.c).
 */

/* what a hero knows about a type of object */
struct type_knowledge {
    char *oc_uname;
    unsigned long oc_sell_minseen, oc_sell_maxseen;
    unsigned long oc_buy_minseen, oc_buy_maxseen;
    Bitfield(oc_name_known, 1);
    Bitfield(oc_encountered, 1);
};

struct hero {
    char *state;            /* all parked variables, one after the other */
    struct type_knowledge *types; /* [NUM_OBJECTS] */
    xint16 dunlev_ureached[MAXDUNGEON];
    struct level_memory *memory;
    struct monst proxy;     /* stands on the map while the hero is parked */
    struct monst placed;    /* the proxy as it was when it was made */
    struct {                /* what has been done to the proxy since */
        int hp, levels, frozen, blinded;
        boolean is_asleep, is_confused, is_stunned;
    } pending;
    boolean has_pending;
    boolean is_proxy_placed;
    boolean is_leaving;     /* done() has been called for them */
    boolean is_gone;        /* their body has been dealt with too */
    int how;                /* DIED and so on */
    char epitaph[BUFSZ];
    uchar vanquished[NUMMONS]; /* only used if there are several heroes */
    boolean is_aside;       /* not on any level, see hero_set_aside() */
    long aside_since;       /* svm.moves */
    coordxy aside_x, aside_y; /* where they will be back */
    timer_element *timers;  /* about what they carry, while aside */
    light_source *lights;
    unsigned ball_id, chain_id; /* while a game is restored */
    char *nomovemsg;        /* gn.nomovemsg of a restored game */
};

typedef gbuf_entry (*gbuf_row_ptr)[COLNO]; /* the type of gg.gbuf */

/* the game's part of variables that hero_switch() exchanges */
struct game_part {
    struct flag flags;
    struct instance_flags iflags;
    struct context_info context;
};

staticfn void core_level_state(hero_state_fn);
staticfn void all_level_state(hero_state_fn);
staticfn void state_clear(genericptr_t, size_t);
staticfn void level_make_dormant(void);
staticfn void core_hero_state(hero_state_fn);
staticfn void all_hero_state(hero_state_fn);
staticfn void state_count(genericptr_t, size_t);
staticfn void state_copy_out(genericptr_t, size_t);
staticfn void state_copy_in(genericptr_t, size_t);
staticfn void state_note(genericptr_t, size_t);
staticfn void state_measure(genericptr_t, size_t);
staticfn int QSORTCALLBACK state_var_cmp(const genericptr,
                                         const genericptr);
staticfn void game_part_save(struct game_part *);
staticfn void game_part_restore(const struct game_part *);
staticfn struct level_memory *find_level_memory(struct hero *, int, boolean);
staticfn void store_level_memory(struct hero *);
staticfn boolean recall_level_memory(struct hero *);
staticfn void hero_park(struct hero *);
staticfn void hero_unpark(struct hero *);
staticfn void proxy_place(struct hero *);
staticfn void proxy_remove(struct hero *);
staticfn void proxy_collect(struct hero *);
staticfn boolean is_hero_out(int);
staticfn boolean level_awaken(int);
staticfn void hero_find_pointers(void);
staticfn void hero_see_level(void);
staticfn void hero_shift_times(long);
staticfn void objects_shift_times(struct obj *, long);
staticfn void hero_genocided(void);
staticfn void hero_settle(int, int);
staticfn void hero_description(char *, int);
staticfn void hero_leave(void);
#ifdef NH_TESTSEED
staticfn void state_spoil(genericptr_t, size_t);
#endif

static struct hero heroes[MAXHEROES];

/* what a hero who can't act does when they can again; saved games contain
   the numbers of these, so only add new ones at the end */
static const occupation_fn helpless_ends[] = {
    0, eatmdone, unfaint, Hear_again, prayer_done, unstolenarm, stealarm,
    Finish_digestion, Armor_on, Armor_off, Boots_on, Boots_off, Cloak_on,
    Cloak_off, Gloves_on, Gloves_off, Helmet_on, Helmet_off, Shield_on,
    Shield_off, Shirt_on, Shirt_off,
};

/* a game is being saved or restored: heroes are exchanged for the sake of
   their variables only, see hero_exchange() */
static boolean is_exchanging = FALSE;

/* every copied variable starts at a multiple of this */
#define STATE_ALIGN 16
#define state_space(size) \
    (((size) + (STATE_ALIGN - 1)) & ~(size_t) (STATE_ALIGN - 1))

/* for the functions that are passed to all_hero_state() */
static size_t state_size;      /* of all variables together */
static char *state_pos;        /* next one in a parked copy */

/* the variables in the order of their addresses, for hero_state_ptr() */
static struct state_var {
    char *start;
    size_t size, offset;    /* offset: in a parked copy */
} *state_vars;
static int num_state_vars;

/* A level with heroes on it that isn't the one in memory, because somebody
   on another level is active.  Everything on it stays where it is in memory,
   so pointers to its monsters and objects stay valid; only the variables
   that lead to them are exchanged.  A level that nobody is on is dormant: it
   is in its file, as in a game with one hero. */
static struct parked_level {
    struct parked_level *next;
    int ledger;
    char *state;                /* all_level_state() */
    timer_element *timers;
    light_source *lights;
    /* fields of game_part that are about the level */
    int purge_monsters;
    boolean bypasses;
} *parked_levels;
static size_t level_state_size;

/* the level's variables in decl.c.  Missing are some that are only used
   while a level is being made or entered: gb.bughack, gl.lregions,
   gl.lev_message, gm.made_branch, gm.min_rx and the like, gs.smeq and
   gv.vault_x.  The timers and light sources are taken care of apart from
   the others, because the lists also contain what the heroes carry. */
staticfn void
core_level_state(hero_state_fn fn)
{
    LEVEL_STATE(svl.level);
    LEVEL_STATE(gb.billobjs);
    LEVEL_STATE(svb.bbubbles);
    LEVEL_STATE(ge.ebubbles);
    LEVEL_STATE(gd.doorindex);
    LEVEL_STATE(svd.doors);
    LEVEL_STATE(svd.doors_alloc);
    LEVEL_STATE(svd.dndest);
    LEVEL_STATE(svu.updest);
    LEVEL_STATE(sve.exclusion_zones);
    LEVEL_STATE(gf.ftrap);
    LEVEL_STATE(gn.nsubroom);
    LEVEL_STATE(svn.nroom);
    LEVEL_STATE(svr.rooms);
    LEVEL_STATE(gr.regions);
    LEVEL_STATE(svn.n_regions);
    LEVEL_STATE(gm.max_regions);
    LEVEL_STATE(gs.stairs);
    LEVEL_STATE(gw.wportal);
    LEVEL_STATE(svo.omoves);
    LEVEL_STATE(svx.xmin);
    LEVEL_STATE(svx.xmax);
    LEVEL_STATE(svy.ymin);
    LEVEL_STATE(svy.ymax);
}

staticfn void
all_level_state(hero_state_fn fn)
{
    core_level_state(fn);
    engrave_level_state(fn);
    mkmaze_level_state(fn);
    vision_level_state(fn);
    worm_level_state(fn);
}

/* the hero's variables in decl.c and those without a file of their own */
staticfn void
core_hero_state(hero_state_fn fn)
{
    /* the hero */
    HERO_STATE(u);
    HERO_STATE(svq.quest_status);
    HERO_STATE(gy.youmonst);
    HERO_STATE(ubirthday);
    HERO_STATE(gu.urole);
    HERO_STATE(gu.urace);
    HERO_STATE(gu.unweapon);
    HERO_STATE(gu.uasmon_generation);
    HERO_STATE(gu.uasmon_top_of_moveloop);
    HERO_STATE(gu.uz_save);
    HERO_STATE(svp.plname);
    HERO_STATE(svp.pl_character);
    HERO_STATE(gp.plnamelen);
    HERO_STATE(gp.pl_race);
    HERO_STATE(gc.catname);
    HERO_STATE(gd.dogname);
    HERO_STATE(gh.horsename);
    HERO_STATE(gp.petname_used);
    HERO_STATE(gp.preferred_pet);

    /* inventory */
    HERO_STATE(gi.invent);
    HERO_STATE(uarm);
    HERO_STATE(uarmc);
    HERO_STATE(uarmh);
    HERO_STATE(uarms);
    HERO_STATE(uarmg);
    HERO_STATE(uarmf);
    HERO_STATE(uarmu);
    HERO_STATE(uskin);
    HERO_STATE(uamul);
    HERO_STATE(uleft);
    HERO_STATE(uright);
    HERO_STATE(ublindf);
    HERO_STATE(uwep);
    HERO_STATE(uswapwep);
    HERO_STATE(uquiver);
    HERO_STATE(uball);
    HERO_STATE(uchain);
    HERO_STATE(gl.lastinvnr);
    HERO_STATE(gl.loot_reset_justpicked);

    /* current activity */
    HERO_STATE(gm.multi);
    HERO_STATE(gm.multi_reason);
    HERO_STATE(gm.multireasonbuf);
    HERO_STATE(gn.nomovemsg);
    HERO_STATE(ga.afternmv);
    HERO_STATE(go.occupation);
    HERO_STATE(go.occtime);
    HERO_STATE(go.occtxt);
    HERO_STATE(gc.command_queue);
    HERO_STATE(gc.command_count);
    HERO_STATE(gc.cmd_key);
    HERO_STATE(gc.clicklook_cc);
    HERO_STATE(gl.last_command_count);
    HERO_STATE(gi.in_doagain);
    HERO_STATE(gi.item_action_in_progress);
    HERO_STATE(ge.ext_tlist);
    HERO_STATE(gx.xlock);
    HERO_STATE(gt.trapinfo);
    HERO_STATE(gp.p_trouble);
    HERO_STATE(gp.p_type);
    HERO_STATE(gp.p_aligntyp);
    HERO_STATE(gd.dfr_pre_msg);
    HERO_STATE(gd.dfr_post_msg);
    HERO_STATE(gd.did_nothing_flag);
    HERO_STATE(gd.domove_attempting);
    HERO_STATE(gd.domove_succeeded);
    HERO_STATE(gd.defer_see_monsters);
    HERO_STATE(gd.done_money);
    HERO_STATE(gd.done_seq);
    HERO_STATE(gp.pending_terrain_effects);
    HERO_STATE(gp.pickup_encumbrance);
    HERO_STATE(gk.kickedloc);
    HERO_STATE(gb.bldrpush_oid);
    HERO_STATE(gb.bldrpushtime);
    HERO_STATE(ge.eatmbuf);
    HERO_STATE(gf.force_save_hs);
    HERO_STATE(gg.gas_cloud_diss_within);
    HERO_STATE(gg.gas_cloud_diss_seen);
    HERO_STATE(gf.followmsg);
    HERO_STATE(gh.hero_seq);
    HERO_STATE(gh.hitmsg_mid);
    HERO_STATE(gh.hitmsg_prev);
    HERO_STATE(gm.mkot_trap_warn_count);
    HERO_STATE(go.oldcap);
    HERO_STATE(ga.articulo_mortis);
    HERO_STATE(gs.stealoid);
    HERO_STATE(gs.stealmid);
    HERO_STATE(gw.wailmsg);
    HERO_STATE(gw.wasinwater);
    HERO_STATE(gw.were_changes);
    HERO_STATE(svk.killer);

    /* knowledge */
    HERO_STATE(svs.spl_book);
    HERO_STATE(gs.spl_sortmode);
    HERO_STATE(gs.spl_orderindx);
    HERO_STATE(svd.disco);
    HERO_STATE(svm.mapseenchn);

    /* screen */
    HERO_STATE(gg.gbuf);
    HERO_STATE(gg.gbuf_start);
    HERO_STATE(gg.gbuf_stop);
    HERO_STATE(gg.getposx);
    HERO_STATE(gg.getposy);
    HERO_STATE(gb.blstats);
    HERO_STATE(gb.blinit);
#ifdef STATUS_HILITES
    HERO_STATE(gb.bl_hilite_moves);
#endif
    HERO_STATE(gb.bot_disabled);
    HERO_STATE(gc.cond_hilites);
    HERO_STATE(gc.condmenu_sortorder);
    HERO_STATE(gn.now_or_before_idx);
    HERO_STATE(gu.update_all);
    HERO_STATE(gv.valset);
    HERO_STATE(disp);
    HERO_STATE(gt.toplines);
    HERO_STATE(gp.prevmsg);
#ifdef DUMPLOG_CORE
    HERO_STATE(gs.saved_pline_index);
    HERO_STATE(gs.saved_plines);
#endif
    HERO_STATE(gv.viz_array);
    HERO_STATE(gv.viz_rmin);
    HERO_STATE(gv.viz_rmax);
    HERO_STATE(gv.vision_full_recalc);

    /* interface */
    HERO_STATE(windowprocs);
    HERO_STATE(WIN_MESSAGE);
    HERO_STATE(WIN_STATUS);
    HERO_STATE(WIN_MAP);
    HERO_STATE(WIN_INVEN);
    HERO_STATE(ge.en_win);
    HERO_STATE(ge.en_via_menu);
    HERO_STATE(gc.cached_pickinv_win);
    HERO_STATE(gc.core_invent_state);
    HERO_STATE(gi.in_sync_perminvent);
    HERO_STATE(gl.last_winchoice);
    HERO_STATE(gt.toptenwin);
    HERO_STATE(gt.tc_gbl_data);

    /* symbols */
    HERO_STATE(gs.symset);
    HERO_STATE(gs.showsyms);
    HERO_STATE(gc.currentgraphics);
    HERO_STATE(gp.primary_syms);
    HERO_STATE(gr.rogue_syms);
    HERO_STATE(go.ov_primary_syms);
    HERO_STATE(go.ov_rogue_syms);
    HERO_STATE(gs.sym_customizations);
    HERO_STATE(gg.glyphmap_perlevel_flags);
    HERO_STATE(gg.glyph_reset_timestamp);

    /* options */
    HERO_STATE(a11y);
#ifdef CHANGE_COLOR
    HERO_STATE(ga.altpalette);
#endif
    HERO_STATE(gc.Cmd);
    HERO_STATE(gc.cmd_bind);
    HERO_STATE(ga.apelist);
    HERO_STATE(gc.color_colorings);
    HERO_STATE(gm.menu_colorings);
    HERO_STATE(gm.mapped_menu_cmds);
    HERO_STATE(gp.plinemsg_types);
    HERO_STATE(gw.wsettings);
    HERO_STATE(go.opt_phase);
    HERO_STATE(go.opt_initial);
    HERO_STATE(go.opt_from_file);
    HERO_STATE(go.opt_need_redraw);
    HERO_STATE(go.opt_need_glyph_reset);
    HERO_STATE(go.opt_need_promptstyle);
    HERO_STATE(go.opt_reset_customcolors);
    HERO_STATE(go.opt_reset_customsymbols);
    HERO_STATE(go.opt_update_basic_palette);
    HERO_STATE(go.opt_symset_changed);

    /* partly the game's */
    HERO_STATE(flags);
    HERO_STATE(iflags);
    HERO_STATE(svc.context);
}

/* call fn for every variable that belongs to the hero, always in the same
   order */
staticfn void
all_hero_state(hero_state_fn fn)
{
    core_hero_state(fn);
    allmain_hero_state(fn);
    artifact_hero_state(fn);
    botl_hero_state(fn);
    cmd_hero_state(fn);
    display_hero_state(fn);
    do_hero_state(fn);
    do_wear_hero_state(fn);
    eat_hero_state(fn);
    hack_hero_state(fn);
    invent_hero_state(fn);
    mkmaze_hero_state(fn);
    options_hero_state(fn);
    teleport_hero_state(fn);
    track_hero_state(fn);
    uhitm_hero_state(fn);
    vision_hero_state(fn);
    windows_hero_state(fn);
#ifdef TTY_GRAPHICS
    /* a hero with another interface has these too, unused */
    getline_hero_state(fn);
    termcap_hero_state(fn);
    topl_hero_state(fn);
    wintty_hero_state(fn);
#endif
}

staticfn void
state_count(genericptr_t var UNUSED, size_t size UNUSED)
{
    ++num_state_vars;
}

staticfn void
state_copy_out(genericptr_t var, size_t size)
{
    (void) memcpy((genericptr_t) state_pos, var, size);
    state_pos += state_space(size);
}

staticfn void
state_copy_in(genericptr_t var, size_t size)
{
    (void) memcpy(var, (genericptr_t) state_pos, size);
    state_pos += state_space(size);
}

/* remember where a variable is, and where its parked copies are */
staticfn void
state_note(genericptr_t var, size_t size)
{
    struct state_var *entry = &state_vars[num_state_vars++];

    entry->start = (char *) var;
    entry->size = size;
    entry->offset = state_size;
    state_size += state_space(size);
}

/* the space needed for a parked level */
staticfn void
state_measure(genericptr_t var UNUSED, size_t size)
{
    level_state_size += state_space(size);
}

staticfn void
state_clear(genericptr_t var, size_t size)
{
    (void) memset(var, 0, size);
}

staticfn int QSORTCALLBACK
state_var_cmp(const genericptr vptr1, const genericptr vptr2)
{
    const struct state_var *v1 = (const struct state_var *) vptr1,
                           *v2 = (const struct state_var *) vptr2;

    return (v1->start < v2->start) ? -1 : (v1->start > v2->start);
}

/* where hero i's value of a variable is; 'var' is the address of the
   variable itself, or of a part of it.  Use the HERO() macro. */
genericptr_t
hero_state_ptr(int i, genericptr_t var)
{
    char *wanted = (char *) var;
    int low = 0, high = num_state_vars - 1, mid;

    if (i < 0 || i >= gh.nheroes)
        panic("hero_state_ptr: no hero %d", i);
    if (i == gh.active_hero)
        return var;
    while (low < high) { /* the last variable that starts at or before it */
        mid = (low + high + 1) / 2;
        if (state_vars[mid].start <= wanted)
            low = mid;
        else
            high = mid - 1;
    }
    if (wanted < state_vars[low].start
        || wanted >= state_vars[low].start + state_vars[low].size)
        panic("hero_state_ptr: variable doesn't belong to a hero");
    return (genericptr_t) (heroes[i].state + state_vars[low].offset
                           + (wanted - state_vars[low].start));
}

/* remember the fields that all heroes share */
staticfn void
game_part_save(struct game_part *part)
{
    part->flags = flags;
    part->iflags = iflags;
    part->context = svc.context;
}

/* the active hero has just changed; put back the fields that all share */
staticfn void
game_part_restore(const struct game_part *part)
{
#define KEEP(from, to, field) ((to).field = (from).field)
    KEEP(part->flags, flags, debug);
    KEEP(part->flags, flags, explore);
    KEEP(part->flags, flags, moonphase);
    KEEP(part->flags, flags, friday13);
    KEEP(part->flags, flags, ins_chkpt);
    KEEP(part->flags, flags, bones);

    KEEP(part->iflags, iflags, debug_fuzzer);
    KEEP(part->iflags, iflags, fuzzerpending);
    KEEP(part->iflags, iflags, sanity_check);
    KEEP(part->iflags, iflags, sanity_no_check);
    KEEP(part->iflags, iflags, debug_overwrite_stairs);
    KEEP(part->iflags, iflags, debug_mongen);
    KEEP(part->iflags, iflags, debug_hunger);
    KEEP(part->iflags, iflags, debug_prevent_pline);
    KEEP(part->iflags, iflags, debug);
    KEEP(part->iflags, iflags, vision_inited);
    KEEP(part->iflags, iflags, purge_monsters);
    KEEP(part->iflags, iflags, in_lua);
    KEEP(part->iflags, iflags, lua_testing);
    KEEP(part->iflags, iflags, in_parse);
    KEEP(part->iflags, iflags, in_dumplog);

    KEEP(part->context, svc.context, ident);
    KEEP(part->context, svc.context, no_of_wizards);
    KEEP(part->context, svc.context, current_fruit);
    KEEP(part->context, svc.context, rndencode);
    KEEP(part->context, svc.context, made_amulet);
    KEEP(part->context, svc.context, mon_moving);
    KEEP(part->context, svc.context, bypasses);
    KEEP(part->context, svc.context, tribute);
    /* the prizes are objects that exist once; whether the hero has been to
       Minetown is their own */
    KEEP(part->context, svc.context, achieveo.mines_prize_oid);
    KEEP(part->context, svc.context, achieveo.soko_prize_oid);
    KEEP(part->context, svc.context, achieveo.castle_prize_old);
    KEEP(part->context, svc.context, achieveo.mines_prize_otyp);
    KEEP(part->context, svc.context, achieveo.soko_prize_otyp);
    KEEP(part->context, svc.context, achieveo.castle_prize_otyp);
    KEEP(part->context, svc.context, lifelist); /* goes with svm.mvitals */
#undef KEEP
}

/* what the hero remembers of a level; if there is nothing, either a new
   empty memory or Null */
staticfn struct level_memory *
find_level_memory(struct hero *hero, int ledger, boolean create)
{
    struct level_memory *mem;
    coordxy x, y;

    for (mem = hero->memory; mem; mem = mem->next)
        if (mem->ledger == ledger)
            return mem;
    if (!create)
        return (struct level_memory *) 0;
    mem = (struct level_memory *) alloc(sizeof *mem);
    (void) memset((genericptr_t) mem, 0, sizeof *mem);
    mem->ledger = ledger;
    for (x = 0; x < COLNO; ++x)
        for (y = 0; y < ROWNO; ++y) {
            mem->glyph[x][y] = GLYPH_UNEXPLORED;
            mem->lastseentyp[x][y] = STONE;
        }
    mem->next = hero->memory;
    hero->memory = mem;
    return mem;
}

/* what the active hero remembers of the level in memory is kept in the map
   itself, as in a game with one hero; put it away */
staticfn void
store_level_memory(struct hero *hero)
{
    struct level_memory *mem = find_level_memory(hero, ledger_no(&u.uz),
                                                 TRUE);
    coordxy x, y;

    for (x = 0; x < COLNO; ++x)
        for (y = 0; y < ROWNO; ++y) {
            mem->glyph[x][y] = levl[x][y].glyph;
            mem->seenv[x][y] = levl[x][y].seenv;
            mem->waslit[x][y] = levl[x][y].waslit;
        }
    (void) memcpy((genericptr_t) mem->lastseentyp,
                  (genericptr_t) svl.lastseentyp, sizeof svl.lastseentyp);
}

/* and get it back; returns whether there was any */
staticfn boolean
recall_level_memory(struct hero *hero)
{
    int ledger = ledger_no(&u.uz);
    boolean known = (find_level_memory(hero, ledger, FALSE) != 0);
    struct level_memory *mem = find_level_memory(hero, ledger, TRUE);
    coordxy x, y;

    for (x = 0; x < COLNO; ++x)
        for (y = 0; y < ROWNO; ++y) {
            levl[x][y].glyph = mem->glyph[x][y];
            levl[x][y].seenv = mem->seenv[x][y];
            levl[x][y].waslit = mem->waslit[x][y];
        }
    (void) memcpy((genericptr_t) svl.lastseentyp,
                  (genericptr_t) mem->lastseentyp, sizeof svl.lastseentyp);
    return known;
}

/* copy the active hero's state into its parked place */
staticfn void
hero_park(struct hero *hero)
{
    int i;

    if (!hero->state) {
        hero->state = (char *) alloc((unsigned) state_size);
        hero->types = (struct type_knowledge *) alloc(
            (unsigned) (NUM_OBJECTS * sizeof (struct type_knowledge)));
    }
    state_pos = hero->state;
    all_hero_state(state_copy_out);

    for (i = 0; i < NUM_OBJECTS; ++i) {
        struct type_knowledge *known = &hero->types[i];

        known->oc_uname = objects[i].oc_uname;
        known->oc_sell_minseen = objects[i].oc_sell_minseen;
        known->oc_sell_maxseen = objects[i].oc_sell_maxseen;
        known->oc_buy_minseen = objects[i].oc_buy_minseen;
        known->oc_buy_maxseen = objects[i].oc_buy_maxseen;
        known->oc_name_known = objects[i].oc_name_known;
        known->oc_encountered = objects[i].oc_encountered;
    }
    for (i = 0; i < MAXDUNGEON; ++i)
        hero->dunlev_ureached[i] = svd.dungeons[i].dunlev_ureached;

    if (u.uz.dlevel && !is_exchanging)
        store_level_memory(hero);
}

/* make a parked hero the active one */
staticfn void
hero_unpark(struct hero *hero)
{
    struct game_part shared;
    int i;

    game_part_save(&shared);
    state_pos = hero->state;
    all_hero_state(state_copy_in);
    game_part_restore(&shared);

    for (i = 0; i < NUM_OBJECTS; ++i) {
        struct type_knowledge *known = &hero->types[i];

        objects[i].oc_uname = known->oc_uname;
        objects[i].oc_sell_minseen = known->oc_sell_minseen;
        objects[i].oc_sell_maxseen = known->oc_sell_maxseen;
        objects[i].oc_buy_minseen = known->oc_buy_minseen;
        objects[i].oc_buy_maxseen = known->oc_buy_maxseen;
        objects[i].oc_name_known = known->oc_name_known;
        objects[i].oc_encountered = known->oc_encountered;
    }
    for (i = 0; i < MAXDUNGEON; ++i)
        svd.dungeons[i].dunlev_ureached = hero->dunlev_ureached[i];

    if (u.uz.dlevel && !is_exchanging)
        (void) recall_level_memory(hero);
}

/* once, before the options are read */
void
hero_state_init(void)
{
    num_state_vars = 0;
    all_hero_state(state_count);
    state_vars = (struct state_var *) alloc(
        (unsigned) (num_state_vars * sizeof (struct state_var)));
    num_state_vars = 0;
    state_size = 0;
    all_hero_state(state_note);
    qsort((genericptr_t) state_vars, num_state_vars, sizeof *state_vars,
          state_var_cmp);
    all_level_state(state_measure);
    gh.nheroes = 1;
    gh.active_hero = 0;
}

/* Set the level in memory aside.  Afterwards there is none, which is like
   the start of the game or after savelev() has freed it: another one can be
   made, read or unparked. */
void
level_park(void)
{
    struct parked_level *parked
        = (struct parked_level *) alloc(sizeof *parked);

    parked->ledger = ledger_no(&u.uz);
    parked->state = (char *) alloc((unsigned) level_state_size);
    state_pos = parked->state;
    all_level_state(state_copy_out);
    /* while it can still be told what is on the level */
    parked->timers = level_timers_take();
    parked->lights = level_lights_take();
    parked->purge_monsters = iflags.purge_monsters;
    parked->bypasses = svc.context.bypasses;
    all_level_state(state_clear);
    iflags.purge_monsters = 0;
    /* context.bypasses stays, because of objects that aren't on the level */
    parked->next = parked_levels;
    parked_levels = parked;
}

/* bring a parked level back; returns False if it isn't parked */
boolean
level_unpark(int ledger)
{
    struct parked_level *parked, **prev;

    for (prev = &parked_levels; (parked = *prev) != 0; prev = &parked->next)
        if (parked->ledger == ledger)
            break;
    if (!parked)
        return FALSE;
    *prev = parked->next;
    state_pos = parked->state;
    all_level_state(state_copy_in);
    level_timers_put(parked->timers);
    level_lights_put(parked->lights);
    iflags.purge_monsters = parked->purge_monsters;
    svc.context.bypasses |= parked->bypasses;
    free((genericptr_t) parked->state);
    free((genericptr_t) parked);
    return TRUE;
}

/* the last hero on the level in memory has left the game, and others are
   somewhere else: write it to its file, as goto_level() does */
staticfn void
level_make_dormant(void)
{
    NHFILE *nhfp = currentlevel_rewrite();

    if (!nhfp)
        panic("level_make_dormant: can't write level %d", ledger_no(&u.uz));
    keepdogs(FALSE); /* for those who are accessible everywhere */
    update_mlstmv();
    if (nhfp->structlevel)
        bufon(nhfp->fd);
    nhfp->mode = WRITING | FREEING;
    savelev(nhfp, ledger_no(&u.uz));
    close_nhfile(nhfp);
    stairway_free_all();
    if (svd.doors)
        free((genericptr_t) svd.doors);
    all_level_state(state_clear);
}

/* the opposite: read a level that nobody is on; returns False if there is no
   such level */
staticfn boolean
level_awaken(int ledger)
{
    char whynot[BUFSZ];
    NHFILE *nhfp;

    if (!(svl.level_info[ledger].flags & LFILE_EXISTS))
        return FALSE;
    nhfp = open_levelfile((xint8) ledger, whynot);
    if (!nhfp)
        return FALSE;
    getlev(nhfp, svh.hackpid, (xint8) ledger);
    close_nhfile(nhfp);
    return TRUE;
}

/* is there no trace of a hero on any level, for now or for good? */
staticfn boolean
is_hero_out(int i)
{
    return (heroes[i].is_gone || heroes[i].is_aside);
}

/* is a hero on the level in memory?  That is always the active one's. */
boolean
is_hero_here(int i)
{
    return (!is_hero_out(i)
            && (i == gh.active_hero
                || on_level(&HERO(i, struct you, u).uz, &u.uz)));
}

/* does another hero on the level keep shape changers from changing? */
boolean
has_shape_protector_here(void)
{
    struct prop *prop;
    int i;

    for (i = 0; i < gh.nheroes; ++i) {
        prop = &HERO(i, struct you, u).uprops[PROT_FROM_SHAPE_CHANGERS];
        if (i != gh.active_hero && (prop->intrinsic || prop->extrinsic)
            && is_hero_here(i))
            return TRUE;
    }
    return FALSE;
}

/* is anybody else on the active hero's level, perhaps about to leave? */
boolean
has_others_here(void)
{
    int i;

    for (i = 0; i < gh.nheroes; ++i)
        if (i != gh.active_hero && is_hero_here(i))
            return TRUE;
    return FALSE;
}

/* is anybody else still outside of the Planes? */
boolean
has_others_in_dungeon(void)
{
    int i;

    for (i = 0; i < gh.nheroes; ++i)
        if (i != gh.active_hero && !is_hero_out(i)
            && !In_endgame(&HERO(i, struct you, u).uz))
            return TRUE;
    return FALSE;
}

/* how many heroes on the level are still playing */
int
heroes_here(void)
{
    int i, n = 0;

    for (i = 0; i < gh.nheroes; ++i)
        n += (is_hero_present(i) && is_hero_here(i));
    return n;
}

/* the numbers of all levels with heroes, in the order of the heroes; returns
   how many there are, at most MAXHEROES */
int
occupied_levels(int *ledgers)
{
    int i, j, n = 0;

    for (i = 0; i < gh.nheroes; ++i) {
        if (is_hero_out(i))
            continue;
        ledgers[n] = ledger_no(&HERO(i, struct you, u).uz);
        for (j = 0; ledgers[j] != ledgers[n]; ++j)
            continue;
        if (j == n)
            ++n;
    }
    return n;
}

/* make somebody on a level active; returns False if nobody is there */
boolean
level_activate(int ledger)
{
    int i;

    if (!is_hero_out(gh.active_hero) && ledger_no(&u.uz) == ledger)
        return TRUE;
    for (i = 0; i < gh.nheroes; ++i)
        if (!is_hero_out(i)
            && ledger_no(&HERO(i, struct you, u).uz) == ledger) {
            hero_switch(i);
            return TRUE;
        }
    return FALSE;
}

/* goto_level() is about to take the active hero away */
void
hero_leaves_level(void)
{
    struct obj *otmp;

    leave_hero_bubble();
    /* what they were eating or reading from the floor stays; the level may
       be written while they are away, so remember only the ids, as
       saveobjchn() does */
    if ((otmp = svc.context.victual.piece) != 0 && !carried(otmp)) {
        svc.context.victual.o_id = otmp->o_id;
        svc.context.victual.piece = (struct obj *) 0;
    }
    if ((otmp = svc.context.tin.tin) != 0 && !carried(otmp)) {
        svc.context.tin.o_id = otmp->o_id;
        svc.context.tin.tin = (struct obj *) 0;
    }
    if ((otmp = svc.context.spbook.book) != 0 && !carried(otmp)) {
        svc.context.spbook.o_id = otmp->o_id;
        svc.context.spbook.book = (struct obj *) 0;
    }
    store_level_memory(&heroes[gh.active_hero]);
    regions_forget_hero();
}

/* the things that the active hero was busy with */
staticfn void
hero_find_pointers(void)
{
    if (svc.context.victual.o_id && !svc.context.victual.piece)
        svc.context.victual.piece = find_oid(svc.context.victual.o_id);
    if (svc.context.tin.o_id && !svc.context.tin.tin)
        svc.context.tin.tin = find_oid(svc.context.tin.o_id);
    if (svc.context.spbook.o_id && !svc.context.spbook.book)
        svc.context.spbook.book = find_oid(svc.context.spbook.o_id);
}

/* The active hero is on another level now, which has perhaps just been made.
   Returns whether it is new for them.  What the map says is what somebody
   else remembers of it. */
boolean
hero_enters_level(boolean made)
{
    struct hero *hero = &heroes[gh.active_hero];

    initrack();
    /* getlev() does this too, but not for a level that was parked */
    hero_find_pointers();
    if (made) {
        heroes_forget_level();
        store_level_memory(hero);
        return TRUE;
    }
    if (recall_level_memory(hero))
        return FALSE;
    init_mapseen(&u.uz);
    if (In_sokoban(&u.uz))
        premap_detect(); /* everybody knows these */
    return TRUE;
}

/* put a monster that stands for the active hero on the map, so that others
   find somebody there.  It isn't on the fmon list, so it is never moved or
   saved like a monster. */
staticfn void
proxy_place(struct hero *hero)
{
    struct monst *mon = &hero->proxy;

    (void) memset((genericptr_t) mon, 0, sizeof *mon);
    mon->data = gy.youmonst.data;
    mon->mnum = u.umonnum;
    mon->cham = NON_PM;
    mon->m_id = gy.youmonst.m_id;
    mon->m_lev = (uchar) (Upolyd ? mons[u.umonnum].mlevel : u.ulevel);
    mon->mhp = Upolyd ? u.mh : u.uhp;
    mon->mhpmax = Upolyd ? u.mhmax : u.uhpmax;
    mon->female = Upolyd ? u.mfemale : flags.female;
    mon->malign = 0;
    mon->minvis = mon->perminvis = (Invis != 0);
    mon->mundetected = u.uundetected;
    mon->mcansee = !Blind;
    mon->mcanmove = (gm.multi >= 0);
    mon->mconf = (Confusion != 0);
    mon->mstun = (Stunned != 0);
    mon->mtrapped = (u.utrap != 0);
    mon->mpeaceful = 1;
    mon->mspeed = Very_fast ? MFAST : 0;
    mon->mx = u.ux, mon->my = u.uy;
    hero->placed = *mon;
    if (hero->has_pending) { /* it hasn't been settled yet */
        mon->mhp -= hero->pending.hp;
        mon->m_lev -= hero->pending.levels;
        if (hero->pending.frozen)
            mon->mcanmove = 0, mon->mfrozen = hero->pending.frozen;
        if (hero->pending.blinded)
            mon->mcansee = 0, mon->mblinded = hero->pending.blinded;
        mon->msleeping |= hero->pending.is_asleep;
        mon->mconf |= hero->pending.is_confused;
        mon->mstun |= hero->pending.is_stunned;
    }
    light_change_monst(&gy.youmonst, mon);
    /* a swallowed hero is where the engulfer is, which is on the map */
    if (!u.ux || u.uswallow || svl.level.monsters[u.ux][u.uy])
        return;
    svl.level.monsters[u.ux][u.uy] = mon;
    hero->is_proxy_placed = TRUE;
}

/* note what has been done to a proxy, for hero_settle() */
staticfn void
proxy_collect(struct hero *hero)
{
    struct monst *mon = &hero->proxy, *was = &hero->placed;
    struct obj *otmp;

    hero->pending.hp = was->mhp - mon->mhp;
    hero->pending.levels = (int) was->m_lev - (int) mon->m_lev;
    hero->pending.frozen = mon->mcanmove ? 0 : mon->mfrozen;
    hero->pending.blinded = mon->mcansee ? 0 : mon->mblinded;
    hero->pending.is_asleep = mon->msleeping;
    hero->pending.is_confused = (mon->mconf && !was->mconf);
    hero->pending.is_stunned = (mon->mstun && !was->mstun);
    hero->has_pending = (hero->pending.hp || hero->pending.levels
                         || hero->pending.frozen || hero->pending.blinded
                         || hero->pending.is_asleep
                         || hero->pending.is_confused
                         || hero->pending.is_stunned);
    /* nothing should be given to a proxy, but don't lose it if it is */
    while ((otmp = mon->minvent) != 0) {
        obj_extract_self(otmp);
        otmp->owornmask = 0L;
        place_object(otmp, mon->mx, mon->my);
    }
    if (mon->mextra)
        dealloc_mextra(mon);
}

staticfn void
proxy_remove(struct hero *hero)
{
    struct monst *mon = &hero->proxy;

    proxy_collect(hero);

    if (hero->is_proxy_placed && svl.level.monsters[mon->mx][mon->my] == mon)
        svl.level.monsters[mon->mx][mon->my] = (struct monst *) 0;
    hero->is_proxy_placed = FALSE;
    light_change_monst(mon, &gy.youmonst);
}

/* the same as next_hero(), but only for those on the active hero's level */
int
next_hero_here(int i)
{
    while (++i < gh.nheroes)
        if (is_hero_here(i)) {
            hero_switch(i);
            return i;
        }
    return -1;
}

/* make the next hero after i active who is still in the game, and return
   their number; -1 if there is none */
int
next_hero(int i)
{
    while (++i < gh.nheroes)
        if (!is_hero_out(i)) {
            hero_switch(i);
            return i;
        }
    return -1;
}

/* is their game not over yet?  They may be set aside. */
boolean
is_hero_playing(int i)
{
    return (!heroes[i].is_leaving && !heroes[i].is_gone);
}

/* is their game over, and everything about it settled? */
boolean
is_hero_gone(int i)
{
    return heroes[i].is_gone;
}

boolean
is_hero_aside(int i)
{
    return heroes[i].is_aside;
}

/* can something happen to them? */
boolean
is_hero_present(int i)
{
    return (is_hero_playing(i) && !heroes[i].is_aside);
}

int
heroes_playing(void)
{
    int i, n = 0;

    for (i = 0; i < gh.nheroes; ++i)
        n += is_hero_playing(i);
    return n;
}

/* has the active hero died, or left in another way, during this action?
   They get no more messages, and all prompts are cancelled. */
boolean
is_hero_leaving(void)
{
    return heroes[gh.active_hero].is_leaving;
}

/* done() has taken leave of the active hero; the rest waits */
void
hero_is_done(int how, const char *epitaph)
{
    struct hero *hero = &heroes[gh.active_hero];

    hero->is_leaving = TRUE;
    hero->how = how;
    (void) strncpy(hero->epitaph, epitaph, sizeof hero->epitaph - 1);
    u.uinvulnerable = TRUE;
    u.uhp = 1;
    if (Upolyd)
        u.mh = 1;
    u.utotype = UTOTYPE_NONE;
    go.occupation = 0;
    gm.multi = 0;
    ga.afternmv = 0;
    svc.context.move = 1;
}

/* the active hero, who is leaving, disappears from the game, and what stays
   behind is put on the map */
staticfn void
hero_leave(void)
{
    struct hero *hero = &heroes[gh.active_hero];
    struct monst *mtmp;
    struct obj *otmp, *statue = 0;
    int how = hero->how;
    coordxy x, y;

    if (u.ustuck)
        unstuck(u.ustuck);
    u.uswallow = 0;
    if (Punished)
        unpunish();
    if (u.usteed)
        dismount_steed(DISMOUNT_BONES);
    for (otmp = gi.invent; otmp; otmp = otmp->nobj)
        if (otmp->otyp == LEASH && otmp->leashmon)
            o_unleash(otmp);
    if (paybill((how == ESCAPED) ? -1 : (how != QUIT), TRUE))
        finish_paybill();
    if (how == ESCAPED)
        forgive_debts();
    paygd(TRUE);
    /* pets lose interest in people */
    for (mtmp = fmon; mtmp; mtmp = mtmp->nmon)
        if (mtmp->mtame && has_edog(mtmp)
            && EDOG(mtmp)->owner == gh.active_hero)
            mtmp->mtame = 0;
    if (emits_light(gy.youmonst.data))
        del_light_source(LS_MONSTER, monst_to_any(&gy.youmonst));
    regions_forget_hero();

    x = u.ux, y = u.uy;
    if (how == ESCAPED || how == ASCENDED) {
        while (gi.invent)
            useupall(gi.invent);
    } else {
        mtmp = (struct monst *) 0;
        if (u.ugrave_arise == LEAVESTATUE) {
            statue = mk_named_object(STATUE, &mons[u.umonnum], x, y,
                                     svp.plname);
        } else if (ismnum(u.ugrave_arise)) {
            gi.in_mklev = TRUE; /* on the hero's own place */
            mtmp = makemon(&mons[u.ugrave_arise], x, y, NO_MINVENT);
            gi.in_mklev = FALSE;
            if (mtmp)
                mtmp = christen_monst(mtmp, svp.plname);
        } else if (u.ugrave_arise == NON_PM && how < GENOCIDED
                   && !(svm.mvitals[u.umonnum].mvflags & G_NOCORPSE)) {
            (void) mk_named_object(CORPSE,
                                   &mons[!Upolyd ? gu.urace.mnum
                                                 : u.umonnum],
                                   x, y, svp.plname);
            if (!IS_GRAVE(levl[x][y].typ)) {
                make_grave(x, y, hero->epitaph);
                if (IS_GRAVE(levl[x][y].typ))
                    levl[x][y].emptygrave = 1;
            }
        }
        drop_upon_death(mtmp, statue, x, y);
        if (mtmp)
            m_dowear(mtmp, TRUE);
    }
    u.ux = u.uy = 0;
    u.umovement = 0;
    hero->is_leaving = FALSE;
    hero->is_gone = TRUE;
    newsym(x, y);
#ifdef HERO_SERVER
    if (is_hero_server)
        herosrv_left(how);
#endif
}

/* Between the actions of heroes and monsters: heroes who have died leave
   the game.  Somebody else is active afterwards if the active hero has. */
void
heroes_safe_point(void)
{
    int i, was_active = gh.active_hero, ledger = ledger_no(&u.uz);

    if (gh.nheroes == 1)
        return;
    heroes_settle();
    for (i = 0; i < gh.nheroes; ++i)
        if (heroes[i].is_leaving) {
            hero_switch(i);
            hero_leave();
        }
    if (!is_hero_out(was_active)) {
        hero_switch(was_active);
    } else if (!level_activate(ledger) && next_hero(-1) < 0) {
#ifdef HERO_SERVER
        /* only heroes who are set aside are left, for whom no time passes;
           the players have to come back first */
        for (i = 0; i < gh.nheroes; ++i)
            if (heroes[i].is_aside && hero_return(i))
                break;
        if (i < gh.nheroes)
            herosrv_stop();
#endif
        panic("heroes_safe_point: nobody is left");
    }
}

/* Also between actions: heroes who have been sent to another level by
   something that others did, go there.  (After their own action
   hero_input_phase() sees to it.) */
void
heroes_change_levels(void)
{
    int i, was_active = gh.active_hero;

    for (i = 0; i < gh.nheroes; ++i)
        if (HERO(i, struct you, u).utotype && is_hero_present(i)) {
            hero_switch(i);
            stop_occupation();
            deferred_goto();
        }
    hero_switch(was_active);
}

/* A monster is to go to another level.  If it stands for a hero, they will;
   returns False if it doesn't. */
boolean
hero_sent_to_level(struct monst *mon, int ledger)
{
    struct hero_visit visit;
    d_level dest;
    int i = hero_of_proxy(mon);

    if (i < 0)
        return FALSE;
    if (DEADMONSTER(mon))
        mon->mhp = 1;
    dest.dnum = ledger_to_dnum((xint16) ledger);
    dest.dlevel = ledger_to_dlev((xint16) ledger);
    hero_visit(&visit, i);
    if (!on_level(&dest, &u.uz) && !is_hero_leaving())
        schedule_goto(&dest, UTOTYPE_NONE, (char *) 0,
                      "You materialize on a different level.");
    hero_visit_end(&visit);
    return TRUE;
}

/* which hero a monster on the map stands for; -1: it's a real monster */
int
hero_of_proxy(const struct monst *mon)
{
    int i;

    for (i = 0; i < gh.nheroes; ++i)
        if (mon == &heroes[i].proxy)
            return i;
    return -1;
}

/* is a monster the active hero's pet?  Those of others are just peaceful. */
boolean
is_own_pet(const struct monst *mon)
{
    return (mon->mtame
            && (gh.nheroes == 1 || !has_edog(mon)
                || EDOG(mon)->owner == gh.active_hero));
}

/* which hero rides a monster; -1: none */
int
hero_riding(const struct monst *mon)
{
    int i;

    for (i = 0; i < gh.nheroes; ++i)
        if (HERO(i, struct you, u).usteed == mon)
            return i;
    return -1;
}

/* the hero whose ball or chain an object is; -1: nobody's */
int
hero_chained_to(const struct obj *obj)
{
    int i;

    for (i = 0; i < gh.nheroes; ++i)
        if (HERO(i, struct obj *, uball) == obj
            || HERO(i, struct obj *, uchain) == obj)
            return i;
    return -1;
}

boolean
is_heros_ball_or_chain(const struct obj *obj)
{
    return (hero_chained_to(obj) >= 0);
}

/* another hero's, which the active one can't do much with */
boolean
is_others_ball_or_chain(const struct obj *obj)
{
    int i = hero_chained_to(obj);

    return (i >= 0 && i != gh.active_hero);
}

/* a monster has become a different struct; see replmon() */
void
heroes_replace_monst(struct monst *from, struct monst *to)
{
    int i;

    for (i = 0; i < gh.nheroes; ++i) {
        struct you *you = &HERO(i, struct you, u);

        if (i == gh.active_hero)
            continue; /* replmon() has done it */
        if (you->ustuck == from)
            you->ustuck = to;
        if (you->usteed == from)
            you->usteed = to;
    }
}

/* a monster is about to go away; parked heroes mustn't point to it (the
   active one is dealt with by the caller) */
void
heroes_forget_monst(const struct monst *mon)
{
    int i;

    for (i = 0; i < gh.nheroes; ++i)
        if (i != gh.active_hero) {
            struct context_info *context = &HERO(i, struct context_info,
                                                 svc.context);

            if (context->polearm.hitmon == mon)
                context->polearm.hitmon = (struct monst *) 0;
        }
}

/* An object goes away or into the active hero's pack; parked heroes who were
   busy with it have to stop */
void
heroes_forget_obj(const struct obj *obj)
{
    int i;

    for (i = 0; i < gh.nheroes; ++i) {
        struct context_info *context;
        boolean stops = FALSE;

        if (i == gh.active_hero) /* the caller sees to it */
            continue;
        context = &HERO(i, struct context_info, svc.context);
        if (context->victual.piece == obj) {
            (void) memset((genericptr_t) &context->victual, 0,
                          sizeof context->victual);
            stops = TRUE;
        }
        if (context->tin.tin == obj) {
            context->tin.tin = (struct obj *) 0;
            context->tin.o_id = 0;
            stops = TRUE;
        }
        if (context->spbook.book == obj) {
            context->spbook.book = (struct obj *) 0;
            context->spbook.o_id = 0;
            stops = TRUE;
        }
        if (HERO(i, struct obj *, gx.xlock.box) == obj) {
            (void) memset((genericptr_t) &HERO(i, struct xlock_s, gx.xlock),
                          0, sizeof gx.xlock);
            stops = TRUE;
        }
        if (HERO(i, struct obj *, gt.trapinfo.tobj) == obj) {
            HERO(i, struct obj *, gt.trapinfo.tobj) = (struct obj *) 0;
            stops = TRUE;
        }
        if (stops)
            HERO(i, occupation_fn, go.occupation) = 0;
    }
}

/* the active hero appears where somebody else may be already, and then goes
   to the nearest free place instead */
void
hero_make_room(void)
{
    coord cc;

    if (gh.nheroes > 1 && svl.level.monsters[u.ux][u.uy]
        && enexto(&cc, u.ux, u.uy, gy.youmonst.data))
        u.ux = cc.x, u.uy = cc.y;
}

/* The same for one who arrives from another level.  If the level is full, a
   monster has to go away for a while.  (This isn't safe in the middle of a
   monster's move.) */
void
hero_make_room_on_arrival(void)
{
    struct monst *mtmp, *nearest = 0;
    coordxy x, y;

    hero_make_room();
    if (!svl.level.monsters[u.ux][u.uy])
        return;
    for (mtmp = fmon; mtmp; mtmp = mtmp->nmon)
        if (!DEADMONSTER(mtmp) && !mon_offmap(mtmp) && !mtmp->isshk
            && !mtmp->ispriest && !mtmp->isgd && hero_riding(mtmp) < 0
            && (!nearest || mdistu(mtmp) < mdistu(nearest)))
            nearest = mtmp;
    if (nearest) {
        x = nearest->mx, y = nearest->my;
        m_into_limbo(nearest);
        if (!svl.level.monsters[x][y]) /* it was no hero's engulfer */
            u.ux = x, u.uy = y;
    }
}

/* is a parked hero in a bubble that is just being moved?  Then they aren't
   anywhere, and mustn't become active. */
boolean
is_hero_afloat(int i)
{
    return (i != gh.active_hero && heroes[i].is_proxy_placed
            && (heroes[i].proxy.mstate & MON_BUBBLEMOVE) != 0);
}

/* a monster has moved in an unusual way: parked heroes who are inside of it
   come along, those it holds get free */
void
heroes_move_with(struct monst *mtmp)
{
    struct hero_visit visit;
    struct you *you;
    int i;

    for (i = 0; i < gh.nheroes; ++i) {
        you = &HERO(i, struct you, u);
        if (i == gh.active_hero || !is_hero_here(i) || you->ustuck != mtmp)
            continue;
        if (is_hero_afloat(i)) {
            you->ustuck = (struct monst *) 0;
            continue;
        }
        hero_visit(&visit, i);
        if (u.uswallow) {
            u_on_newpos(mtmp->mx, mtmp->my);
            check_special_room(FALSE);
            docrt();
        } else if (!m_next2u(mtmp)) {
            unstuck(mtmp);
        }
        hero_visit_end(&visit);
    }
}

/* a monster has another shape now, in which it may be unable to go on holding
   parked heroes, or having them inside */
void
heroes_held_by_newcham(
    struct monst *mtmp,
    struct permonst *olddata,
    const char *oldname)
{
    struct hero_visit visit;
    int i;

    for (i = 0; i < gh.nheroes; ++i) {
        if (i == gh.active_hero || !is_hero_here(i) || is_hero_afloat(i)
            || HERO(i, struct you, u).ustuck != mtmp)
            continue;
        hero_visit(&visit, i);
        (void) newcham_holder(mtmp, olddata, oldname);
        hero_visit_end(&visit);
    }
}

/* a bubble has carried a parked hero, whose proxy isn't on the map now, to
   another place */
void
hero_floated(struct monst *mon, coordxy x, coordxy y)
{
    struct monst *mtmp = m_at(x, y);
    coord cc;

    cc.x = x, cc.y = y;
    if (mtmp && hero_of_proxy(mtmp) < 0)
        mnexto(mtmp, RLOC_NOMSG);
    if ((m_at(x, y) || u_at(x, y)) && !enexto(&cc, x, y, mon->data))
        impossible("no room for a hero in a bubble");
    mon->mx = cc.x, mon->my = cc.y;
    mon->mstate &= ~MON_BUBBLEMOVE;
    svl.level.monsters[cc.x][cc.y] = mon;
    newsym(cc.x, cc.y);
}

/* Something is about to be done to a monster.  If it stands for a parked
   hero, it mustn't be; what happens to the proxy is forgotten when the hero
   becomes active. */
boolean
is_hero_spared(struct monst *mon)
{
    if (gh.nheroes == 1 || hero_of_proxy(mon) < 0)
        return FALSE;
    if (DEADMONSTER(mon))
        mon->mhp = 1;
    return TRUE;
}

/* which hero has an object in their pack, perhaps inside of something else;
   -1: none */
int
hero_carrying(const struct obj *obj)
{
    const struct obj *otmp;
    int i;

    while (obj->where == OBJ_CONTAINED)
        obj = obj->ocontainer;
    if (obj->where != OBJ_INVENT)
        return -1;
    for (i = 0; i < gh.nheroes; ++i)
        for (otmp = HERO(i, struct obj *, gi.invent); otmp; otmp = otmp->nobj)
            if (otmp == obj)
                return i;
    return gh.active_hero; /* just being added or removed */
}

/* part of sanity_check() */
void
heroes_sanity_check(void)
{
    const struct obj *otmp;
    int i;

    if (gh.nheroes == 1)
        return;
    for (i = 0; i < gh.nheroes; ++i) {
        struct you *you = &HERO(i, struct you, u);
        const struct monst *mon = &heroes[i].proxy;

        if (is_hero_out(i)) {
            if (heroes[i].is_proxy_placed)
                impossible("hero %d isn't there but has a proxy", i);
        } else if (i == gh.active_hero) {
            if (heroes[i].is_proxy_placed)
                impossible("active hero %d has a proxy", i);
        } else if (!is_hero_here(i)) {
            ; /* the proxy is on the map of a parked level */
        } else if (!you->uswallow && !heroes[i].is_proxy_placed) {
            impossible("hero %d at <%d,%d> has no proxy", i, you->ux, you->uy);
        } else if (heroes[i].is_proxy_placed
                   && (mon->mx != you->ux || mon->my != you->uy
                       || svl.level.monsters[you->ux][you->uy] != mon)) {
            impossible("hero %d at <%d,%d> has a proxy at <%d,%d>", i,
                       you->ux, you->uy, mon->mx, mon->my);
        }
        for (otmp = HERO(i, struct obj *, gi.invent); otmp; otmp = otmp->nobj)
            if (otmp->where != OBJ_INVENT)
                impossible("hero %d carries an object with where=%d", i,
                           otmp->where);
    }
}

/* the hero with an id, as a monster; Null if there is none */
struct monst *
hero_monst(unsigned nid)
{
    int i;

    for (i = 0; i < gh.nheroes; ++i)
        if (i == gh.active_hero) {
            if (gy.youmonst.m_id == nid || (!i && nid == 1))
                return &gy.youmonst;
        } else if (heroes[i].proxy.m_id == nid) {
            return &heroes[i].proxy;
        }
    return (struct monst *) 0;
}

/* There will be n heroes.  The others get a copy of the first one's state,
   which has to be blank still: this comes before options are read. */
void
heroes_create(int n)
{
    int i;

    for (i = 1; i < n; ++i)
        hero_park(&heroes[i]);
    gh.nheroes = n;
    for (i = 1; i < n; ++i) {
        glyph_map *map = (glyph_map *) alloc(
            (unsigned) (MAX_GLYPH * sizeof (glyph_map)));

        (void) memcpy((genericptr_t) map, (genericptr_t) hero_glyphmap,
                      MAX_GLYPH * sizeof (glyph_map));
        HERO(i, glyph_map *, hero_glyphmap) = map;
        /* these two are the only pointers in the blank state that lead to
           something that changes */
        HERO(i, gbuf_row_ptr, gg.gbuf) = (gbuf_row_ptr) alloc(
            (unsigned) (ROWNO * sizeof *gg.gbuf));
        (void) memcpy((genericptr_t) HERO(i, gbuf_row_ptr, gg.gbuf),
                      (genericptr_t) gg.gbuf, ROWNO * sizeof *gg.gbuf);
    }
}

/* the game has just set up objects[] or dungeons[] with the first hero
   active; the others know as much about them */
void
heroes_share_knowledge(void)
{
    int h, i;

    for (h = 0; h < gh.nheroes; ++h) {
        struct hero *hero = &heroes[h];
        glyph_map *map;

        if (h == gh.active_hero)
            continue;
        for (i = 0; i < NUM_OBJECTS; ++i) {
            hero->types[i].oc_name_known = objects[i].oc_name_known;
            hero->types[i].oc_encountered = objects[i].oc_encountered;
        }
        for (i = 0; i < MAXDUNGEON; ++i)
            hero->dunlev_ureached[i] = svd.dungeons[i].dunlev_ureached;
        map = HERO(h, glyph_map *, hero_glyphmap);
        for (i = 0; i < MAX_GLYPH; ++i)
            map[i].tileidx = hero_glyphmap[i].tileidx;
    }
}

/* the level has just been made; whatever parked heroes remember of it is
   about something else */
void
heroes_forget_level(void)
{
    struct level_memory *mem, **prev;
    int h, ledger = ledger_no(&u.uz);

    for (h = 0; h < gh.nheroes; ++h) {
        if (h == gh.active_hero)
            continue;
        for (prev = &heroes[h].memory; (mem = *prev) != 0; )
            if (mem->ledger == ledger) {
                *prev = mem->next;
                free((genericptr_t) mem);
            } else {
                prev = &mem->next;
            }
    }
}

/* the hero a monster is concerned with when it moves */
int
choose_hero(struct monst *mtmp)
{
    int i, dist, best = -1, best_dist = 0;
    boolean sees, best_sees = FALSE;

    if (gh.nheroes == 1)
        return gh.active_hero;
    for (i = 0; i < gh.nheroes; ++i) {
        struct you *you = &HERO(i, struct you, u);

        if (you->ustuck == mtmp || you->usteed == mtmp)
            return i;
    }
    if (mtmp->mtame && has_edog(mtmp) && EDOG(mtmp)->owner < gh.nheroes
        && is_hero_present(EDOG(mtmp)->owner)
        && is_hero_here(EDOG(mtmp)->owner))
        return EDOG(mtmp)->owner;
    if (mtmp->isshk && (i = shop_customer(mtmp)) >= 0)
        return i;
    /* the nearest one it can see, otherwise the nearest */
    for (i = 0; i < gh.nheroes; ++i) {
        struct you *you = &HERO(i, struct you, u);

        if (!is_hero_present(i) || !is_hero_here(i))
            continue;
        dist = dist2(mtmp->mx, mtmp->my, you->ux, you->uy);
        sees = m_cansee(mtmp, you->ux, you->uy);
        if (best < 0 || (sees && !best_sees)
            || (sees == best_sees && dist < best_dist))
            best = i, best_dist = dist, best_sees = sees;
    }
    return (best < 0) ? gh.active_hero : best;
}

/* draw the other heroes, if the active one sees or senses them */
void
heroes_newsym(void)
{
    int i;

    for (i = 0; i < gh.nheroes; ++i)
        if (heroes[i].is_proxy_placed && is_hero_here(i)
            && !is_hero_afloat(i))
            newsym(heroes[i].proxy.mx, heroes[i].proxy.my);
}

/* Show every hero on the level what has happened: newsym() and its callers draw
   only for the active one.  Only what has changed is sent, because
   show_glyph() compares with the hero's own buffer. */
void
heroes_refresh(void)
{
    int h, glyph, was_active = gh.active_hero;
    coordxy x, y;

    if (gh.nheroes == 1)
        return;
    for_each_hero_here(h) {
        gv.vision_full_recalc = 1; /* walls and doors may have changed */
        vision_recalc(0);
        for (x = 1; x < COLNO; ++x)
            for (y = 0; y < ROWNO; ++y) {
                glyph = glyph_at(x, y); /* the macros use it many times */
                /* a monster that was only sensed may have moved on */
                if (cansee(x, y) || glyph_is_monster(glyph)
                    || glyph_is_warning(glyph))
                    newsym(x, y);
            }
        see_monsters();
        if (disp.botl || disp.botlx)
            bot();
        else if (disp.time_botl)
            timebot();
        flush_screen(1);
    }
    hero_switch(was_active);
}

/* the same on all levels */
void
heroes_refresh_all(void)
{
    int k, n, ledgers[MAXHEROES], was_active = gh.active_hero;

    if (gh.nheroes == 1)
        return;
    n = occupied_levels(ledgers);
    for (k = 0; k < n; ++k)
        if (level_activate(ledgers[k]))
            heroes_refresh();
    hero_switch(was_active);
}

/* is the active hero the first one in the game with their role? */
boolean
hero_has_new_role(void)
{
    int i;

    for (i = 0; i < gh.active_hero; ++i)
        if (HERO(i, struct Role, gu.urole).mnum == gu.urole.mnum)
            return FALSE;
    return TRUE;
}

/* how many different roles the heroes up to the active one have */
int
heroes_different_roles(void)
{
    int i, j, n = 0;

    for (i = 0; i <= gh.active_hero; ++i) {
        for (j = 0; j < i; ++j)
            if (HERO(i, struct Role, gu.urole).mnum
                == HERO(j, struct Role, gu.urole).mnum)
                break;
        if (j == i)
            ++n;
    }
    return n;
}

/* make hero i the active one, and theirs the level in memory; prints nothing
   and uses no random numbers */
void
hero_switch(int i)
{
    d_level dest;
    boolean same_level, saw_invisible, is_dormant = FALSE, awake = TRUE;

    if (i == gh.active_hero)
        return;
    if (i < 0 || i >= gh.nheroes || !heroes[i].state)
        panic("hero_switch: no hero %d", i);

    dest = HERO(i, struct you, u).uz;
    /* at the start of a game nobody is anywhere yet */
    same_level = (on_level(&dest, &u.uz) || !dest.dlevel || !u.uz.dlevel);
    if (!same_level && is_hero_out(gh.active_hero) && !has_others_here()) {
        level_make_dormant();
        is_dormant = TRUE;
    }
    saw_invisible = (See_invisible != 0);
    hero_park(&heroes[gh.active_hero]);
    proxy_place(&heroes[gh.active_hero]);
    if (!same_level && !is_dormant)
        level_park();
    gh.active_hero = i;
    if (!same_level)
        awake = level_unpark(ledger_no(&dest));
    proxy_remove(&heroes[i]);
    hero_unpark(&heroes[i]);
    shops_switch_hero();
    if (!awake) {
        /* the hero is back after they were set aside, or the game is being
           restored; getlev() needs to know who is there */
        if (!level_awaken(ledger_no(&dest)))
            panic("hero_switch: level %d of hero %d isn't there",
                  ledger_no(&dest), i);
        (void) recall_level_memory(&heroes[i]);
    }
    if (heroes[i].proxy.mx /* 0: about to be moved, see mnearto() */
        && (heroes[i].proxy.mx != heroes[i].placed.mx
            || heroes[i].proxy.my != heroes[i].placed.my)) {
        /* somebody has pushed the proxy */
        u_on_newpos(heroes[i].proxy.mx, heroes[i].proxy.my);
        gv.vision_full_recalc = 1;
    }
    /* a disguised monster only blocks the view of those who can see it */
    if (dest.dlevel && (!same_level || saw_invisible != (See_invisible != 0)))
        set_mimic_blocking();
    if (!same_level) {
        oinit(); /* which gems there are depends on the depth */
        quest_level_setup();
    }
}

void
hero_visit(struct hero_visit *visit, int i)
{
    visit->from = gh.active_hero;
    visit->was_moving = svc.context.mon_moving;
    visit->was_bhitpos = gb.bhitpos;
    visit->was_notonhead = gn.notonhead;
    hero_switch(i);
    /* it isn't this hero's own doing */
    svc.context.mon_moving = TRUE;
}

void
hero_visit_end(struct hero_visit *visit)
{
    hero_switch(visit->from);
    svc.context.mon_moving = visit->was_moving;
    gb.bhitpos = visit->was_bhitpos;
    gn.notonhead = visit->was_notonhead;
}

/* the hero who is responsible for what happens now; Null: a monster or
   nobody */
struct monst *
hero_visitor(struct hero_visit *visit)
{
    return (visit->was_moving || visit->from == gh.active_hero)
           ? (struct monst *) 0 : &heroes[visit->from].proxy;
}

/* apply what has been done to a parked hero's proxy to the hero */
staticfn void
hero_settle(int i, int how)
{
    struct hero_visit visit;
    struct monst *by;
    char knam[BUFSZ];
    int hp, levels, frozen, blinded;
    boolean is_asleep, is_confused, is_stunned;

    hero_visit(&visit, i);
    hp = heroes[i].pending.hp, levels = heroes[i].pending.levels;
    frozen = heroes[i].pending.frozen, blinded = heroes[i].pending.blinded;
    is_asleep = heroes[i].pending.is_asleep;
    is_confused = heroes[i].pending.is_confused;
    is_stunned = heroes[i].pending.is_stunned;
    heroes[i].has_pending = FALSE;

    if (!is_hero_leaving()) {
        stop_occupation();
        by = hero_visitor(&visit);
        if (by) {
            hero_description(knam, visit.from);
            if (hp > 0)
                pline("%s hits you%s", Monnam(by), exclam(hp));
        } else {
            Strcpy(knam, "accident");
        }
        if (hp > 0 && how == STONING) {
            urgent_pline("You turn to stone...");
            svk.killer.format = by ? KILLED_BY : KILLED_BY_AN;
            Strcpy(svk.killer.name, knam);
            done(STONING);
        } else if (hp) {
            losehp(hp, knam, by ? KILLED_BY : KILLED_BY_AN);
        }
        if (levels > 0 && !is_hero_leaving())
            losexp("life drainage");
    }
    if (!is_hero_leaving()) {
        if (blinded && can_blnd((struct monst *) 0, &gy.youmonst, AT_BOOM,
                                (struct obj *) 0)) {
            You("are blinded!");
            make_blinded(BlindedTimeout + (long) blinded, FALSE);
        }
        if (is_confused)
            make_confused((HConfusion & TIMEOUT) + (long) rn1(8, 3), TRUE);
        if (is_stunned)
            make_stunned((HStun & TIMEOUT) + (long) rn1(5, 2), TRUE);
        if (is_asleep || frozen) {
            You(is_asleep ? "fall asleep." : "can't move!");
            if (!frozen)
                frozen = rnd(10);
            if (is_asleep) {
                fall_asleep(-frozen, TRUE);
            } else if (gm.multi >= 0) {
                nomul(-frozen);
                gm.multi_reason = "paralyzed";
                gn.nomovemsg = You_can_move_again;
            }
        }
    }
    hero_visit_end(&visit);
}

/* after an action or a monster's move */
void
heroes_settle(void)
{
    int i;

    for (i = 0; i < gh.nheroes; ++i) {
        if (is_hero_out(i))
            continue;
        if (i != gh.active_hero)
            proxy_collect(&heroes[i]);
        if (heroes[i].has_pending) {
            /* if it's the active one, a monster or nobody has done it */
            hero_settle(i, DIED);
        }
    }
}

/* "Alice the Valkyrie", for tombstones (which can't have a comma) */
staticfn void
hero_description(char *buf, int i)
{
    const struct Role *role = &HERO(i, struct Role, gu.urole);
    boolean isfemale = HERO(i, struct flag, flags).female;

    Sprintf(buf, "%s the %s", &HERO(i, char, svp.plname[0]),
            (isfemale && role->name.f) ? role->name.f : role->name.m);
}

/* A monster function is about to kill 'mon', which is a hero.  Afterwards
   their life may have been saved, or they are leaving; the proxy stays on
   the map in both cases, and looks alive. */
void
hero_struck_down(struct monst *mon, int how)
{
    int i = hero_of_proxy(mon);

    if (mon->mhp > 0)
        mon->mhp = 0;
    hero_settle(i, how);
}

/* the active hero kills another one */
void
hero_killed_by_you(struct monst *mon, boolean nomsg)
{
    int i = hero_of_proxy(mon), exper = experience(mon, 0),
        how = gs.stoned ? STONING : DIED;
    boolean was_playing = is_hero_playing(i);

    gs.stoned = FALSE;
    hero_struck_down(mon, how);
    if (!was_playing)
        return;
    if (is_hero_playing(i)) {
        if (!nomsg)
            pline("%s is still alive!", Monnam(mon));
        return;
    }
    if (!nomsg)
        You("kill %s!", mon_nam(mon));
    if (!u.uconduct.killer++)
        livelog_printf(LL_CONDUCT, "killed for the first time");
    more_experienced(exper, 0);
    newexplevel();
}

/* the active hero misses another one */
void
hero_missed_by_you(struct monst *mon)
{
    struct hero_visit visit;

    hero_visit(&visit, hero_of_proxy(mon));
    pline("%s misses you.", Monnam(&heroes[visit.from].proxy));
    stop_occupation();
    hero_visit_end(&visit);
}

/* The active hero, who is polymorphed, hits another one with one of the
   attacks of monsters.  For the other hero that is the same as an attack by
   a monster.  Returns M_ATTK_xxx. */
int
hero_damaged_by_you(struct monst *mon, struct attack *mattk)
{
    struct hero_visit visit;
    struct attack attk = *mattk;
    int i = hero_of_proxy(mon), exper = experience(mon, 0);
    boolean was_playing = is_hero_playing(i);

    switch (attk.adtyp) {
    case AD_STCK: /* holding on */
    case AD_WRAP:
    case AD_DGST:
    case AD_SGLD: /* taking away */
    case AD_SITM:
    case AD_SEDU:
    case AD_SSEX:
    case AD_SAMU:
    case AD_DRIN: /* needs a monster that eats */
        attk.adtyp = AD_PHYS;
        break;
    default:
        break;
    }
    if (is_hero_playing(i)) {
        hero_visit(&visit, i);
        svc.context.mon_moving = visit.was_moving;
        (void) hitmu(&heroes[visit.from].proxy, &attk);
        hero_visit_end(&visit);
    }
    if (was_playing && !is_hero_playing(i)) {
        You("kill %s!", mon_nam(mon));
        if (!u.uconduct.killer++)
            livelog_printf(LL_CONDUCT, "killed for the first time");
        more_experienced(exper, 0);
        newexplevel();
        return M_ATTK_DEF_DIED;
    }
    return M_ATTK_HIT;
}

/* a monster function wants to move a hero to somewhere else */
void
hero_moved_away(struct monst *mon)
{
    struct hero_visit visit;

    hero_visit(&visit, hero_of_proxy(mon));
    if (!u.uswallow && !is_hero_leaving())
        (void) safe_teleds(TELEDS_TELEPORT);
    hero_visit_end(&visit);
}

/* the active hero, or an engulfer's victim's wand, zaps another one */
void
hero_zapped(struct monst *mon, struct obj *obj)
{
    struct hero_visit visit;
    struct monst *by;
    char knam[BUFSZ];
    int i = hero_of_proxy(mon), damage = 0, otyp = obj->otyp;
    boolean was_known, is_learned = FALSE,
            isspell = (obj->oclass == SPBOOK_CLASS);

    if (!is_hero_playing(i))
        return;
    if (otyp == WAN_PROBING) {
        pline("Probing...");
        mstatusline(mon);
        mon->minvent = HERO(i, struct obj *, gi.invent);
        (void) display_minventory(mon, MINV_ALL | MINV_NOLET | PICK_NONE,
                                  (char *) 0);
        mon->minvent = (struct obj *) 0;
        learnwand(obj);
        return;
    }
    if (otyp == WAN_STRIKING || otyp == SPE_FORCE_BOLT) {
        damage = d(2, 12);
        if (Role_if(PM_KNIGHT) && u.uhave.questart)
            damage *= 2;
        if (isspell)
            damage = spell_damage_bonus(damage);
    }
    hero_visit(&visit, i);
    by = hero_visitor(&visit);
    was_known = objects[otyp].oc_name_known;
    stop_occupation();
    switch (otyp) {
    case WAN_STRIKING:
    case SPE_FORCE_BOLT:
        if (Antimagic) {
            shieldeff(u.ux, u.uy);
            pline("Boing!");
        } else if (rnd(20) < 10 + u.uac) {
            pline_The("%s hits you!", isspell ? "force bolt" : "wand");
            if (Half_spell_damage)
                damage = (damage + 1) / 2;
            hero_description(knam, visit.from);
            losehp(damage, by ? knam : "wand", by ? KILLED_BY : KILLED_BY_AN);
        } else {
            pline_The("%s misses you.", isspell ? "force bolt" : "wand");
        }
        is_learned = TRUE;
        break;
    case WAN_CANCELLATION:
    case SPE_CANCELLATION:
        (void) cancel_monst(&gy.youmonst, obj, FALSE, TRUE, FALSE);
        break;
    default:
        damage = zapyourself(obj, FALSE);
        if (damage) {
            hero_description(knam, visit.from);
            losehp(damage, by ? knam : "wand", by ? KILLED_BY : KILLED_BY_AN);
        }
        if (!was_known && objects[otyp].oc_name_known)
            is_learned = TRUE;
        break;
    }
    hero_visit_end(&visit);
    if (is_learned)
        learnwand(obj);
    if (!is_hero_playing(i)) {
        You("kill %s!", mon_nam(mon));
        more_experienced(experience(mon, 0), 0);
        newexplevel();
    }
}

/* show the other heroes to the active one, who is detecting monsters */
void
heroes_detect(int mclass)
{
    int i;

    for (i = 0; i < gh.nheroes; ++i)
        if (i != gh.active_hero && heroes[i].is_proxy_placed
            && is_hero_here(i)
            && (!mclass || heroes[i].proxy.data->mlet == mclass))
            map_monst(&heroes[i].proxy, TRUE);
}

/* a monster has died in the active hero's turn, or in its own turn while it
   was concerned with that hero */
void
hero_vanquished(int mndx)
{
    uchar *count = &heroes[gh.active_hero].vanquished[mndx];

    if (*count < 255)
        ++*count;
}

/* how many monsters of a type have died, as far as the active hero is
   concerned.  svm.mvitals[].died is about the whole game. */
int
num_vanquished(int mndx)
{
    return (gh.nheroes > 1) ? heroes[gh.active_hero].vanquished[mndx]
                            : svm.mvitals[mndx].died;
}

/* The active hero has wiped out a kind of creature.  There may have been some
   on the levels where others are, eggs in their packs, and they may have been
   of that kind themselves. */
void
heroes_genocided(void)
{
    int i, was_active = gh.active_hero;
    struct hero_visit visit;

    for (i = 0; i < gh.nheroes; ++i) {
        if (i == was_active || !is_hero_present(i))
            continue;
        hero_visit(&visit, i);
        kill_genocided_monsters();
        hero_genocided();
        update_inventory();
        hero_visit_end(&visit);
    }
}

/* the active hero may be of a kind that somebody else has wiped out */
staticfn void
hero_genocided(void)
{
    if (ugenocided()) {
        if (Upolyd) {
            delayed_killer(POLYMORPH, KILLED_BY_AN, "scroll of genocide");
            You_feel("%s inside.", udeadinside());
        } else {
            svk.killer.format = KILLED_BY_AN;
            Strcpy(svk.killer.name, "scroll of genocide");
            done(GENOCIDED);
        }
    }
    if (Upolyd && !is_hero_leaving()
        && (svm.mvitals[u.umonnum].mvflags & G_GENOD))
        rehumanize();
}

/* is something near the active hero that they shouldn't be left alone with,
   or taken away from? */
boolean
is_hero_threatened(void)
{
    struct monst *mtmp;

    if (u.ustuck || u.uswallow || gm.multi < 0 || u.utotype)
        return TRUE;
    for (mtmp = fmon; mtmp; mtmp = mtmp->nmon)
        if (!DEADMONSTER(mtmp) && !mon_offmap(mtmp) && !mtmp->mpeaceful
            && couldsee(mtmp->mx, mtmp->my) && canspotmon(mtmp))
            return TRUE;
    return FALSE;
}

/* Take a hero off the map, because their player isn't there.  No time passes
   for them until hero_return(), and nothing can happen to them.  Between
   actions only.  Returns False if they are the last one on the map. */
boolean
hero_set_aside(int i)
{
    struct hero *hero = &heroes[i];
    int k, n = 0, was_active = gh.active_hero, ledger = ledger_no(&u.uz);

    for (k = 0; k < gh.nheroes; ++k)
        n += (k != i && is_hero_present(k));
    if (!n || !is_hero_present(i))
        return FALSE;

    hero_switch(i);
    stop_occupation();
    cmdq_clear(CQ_CANNED);
    cmdq_clear(CQ_REPEAT);
    pline("The game goes on without you until you are back.");
    if (u.utrap && u.utraptype == TT_BURIEDBALL)
        buried_ball_to_punishment();
    if (u.ustuck)
        unstuck(u.ustuck);
    u.uswallow = 0;
    if (Punished)
        unplacebc();
    reset_utrap(FALSE);
    set_uinwater(0);
    u.uundetected = 0;
    maybe_reset_pick((struct obj *) 0);
    reset_trapset();
    svc.context.polearm.hitmon = (struct monst *) 0;
    companions_leave(i);
    if (emits_light(gy.youmonst.data))
        del_light_source(LS_MONSTER, monst_to_any(&gy.youmonst));
    hero_leaves_level();

    hero->aside_x = u.ux, hero->aside_y = u.uy;
    hero->aside_since = svm.moves;
    u.ux = u.uy = 0;
    hero->timers = hero_timers_take(i);
    hero->lights = hero_lights_take(i);
    hero->is_aside = TRUE;
    if (was_active != i)
        hero_switch(was_active);
    else if (!level_activate(ledger))
        (void) next_hero(-1);
    heroes_refresh_all();
    return TRUE;
}

/* A hero who was set aside is back, on their old square or near it, and
   active.  Returns False if there is no room for them at the moment. */
boolean
hero_return(int i)
{
    struct hero *hero = &heroes[i];
    struct you *you = &HERO(i, struct you, u);
    int ledgers[MAXHEROES], k, n, was_active = gh.active_hero,
        ledger = ledger_no(&you->uz);
    boolean was_dormant = TRUE;
    coord cc;

    if (!hero->is_aside)
        return FALSE;
    if (ledger == ledger_no(&u.uz))
        was_dormant = FALSE;
    n = occupied_levels(ledgers);
    for (k = 0; k < n; ++k)
        if (ledgers[k] == ledger)
            was_dormant = FALSE;
    if (was_dormant && !(svl.level_info[ledger].flags & LFILE_EXISTS)) {
        /* the others have entered the Planes, and the dungeon is no more */
        you->uz = u.uz;
        hero->aside_x = u.ux, hero->aside_y = u.uy;
        was_dormant = FALSE;
    }
    hero->is_aside = FALSE;
    hero_switch(i);
    if (!hero->aside_x) { /* the one whose place it was has just died */
        u_on_rndspot(0);
        hero->aside_x = u.ux, hero->aside_y = u.uy;
        u.ux = u.uy = 0;
    }
    cc.x = hero->aside_x, cc.y = hero->aside_y;
    if (MON_AT(cc.x, cc.y)
        || !goodpos(cc.x, cc.y, &gy.youmonst, NO_MM_FLAGS)) {
        if (!enexto(&cc, hero->aside_x, hero->aside_y, gy.youmonst.data)) {
            hero->is_aside = TRUE;
            if (was_active != i)
                hero_switch(was_active);
            return FALSE;
        }
    }

    /* for them it is still the turn in which they left */
    hero_shift_times(svm.moves - hero->aside_since);
    timers_postpone(hero->timers, svm.moves - hero->aside_since);
    level_timers_put(hero->timers);
    level_lights_put(hero->lights);
    hero->timers = (timer_element *) 0;
    hero->lights = (light_source *) 0;

    u_on_newpos(cc.x, cc.y);
    hero_see_level();
    if (emits_light(gy.youmonst.data))
        new_light_source(u.ux, u.uy, emits_light(gy.youmonst.data),
                         LS_MONSTER, monst_to_any(&gy.youmonst));
    companions_return(i);
    if (Punished)
        placebc();
    (void) hero_enters_level(FALSE);
    if (was_dormant) { /* as in goto_level() */
        obj_delivery(TRUE);
        losedogs();
        kill_genocided_monsters();
        run_timers();
    }
    docrt();
    /* seen even if messages had been cancelled for them */
    urgent_pline("You are back.");
    check_special_room(FALSE);
    hero_genocided();
    heroes_refresh();
    return TRUE;
}

/* the active hero sees the level for the first time since the game was
   restored or since they were set aside */
staticfn void
hero_see_level(void)
{
    if (Is_rogue_level(&u.uz))
        assign_graphics(ROGUESET);
    reset_glyphmap(gm_levelchange);
    reglyph_darkroom();
    vision_reset();
    gv.vision_full_recalc = 1;
}

/* turns have passed that didn't count for the active hero */
staticfn void
hero_shift_times(long turns)
{
    objects_shift_times(gi.invent, turns);
    svc.context.seer_turn += turns;
    svc.context.next_attrib_check += turns;
    svc.context.digging.lastdigtime += turns;
    if (svc.context.snickersnee_turn)
        svc.context.snickersnee_turn += turns;
    if (u.usleep)
        u.usleep += turns;
    if (gw.wailmsg)
        gw.wailmsg += turns;
    gb.bldrpushtime += turns;
    gh.hero_seq = svm.moves << 3;
}

staticfn void
objects_shift_times(struct obj *obj, long turns)
{
    for (; obj; obj = obj->nobj) {
        if (!age_is_relative(obj))
            obj->age += turns;
        /* what is in an ice box keeps its age anyway */
        if (Has_contents(obj) && obj->otyp != ICE_BOX)
            objects_shift_times(obj->cobj, turns);
    }
}

/*
 * Saving and restoring.  save.c and restore.c write and read the variables
 * of the active hero; hero_exchange() makes them do so for each hero.
 */

/* Make hero i active, but leave the level and the map alone.  Nothing may
   be done with it until the hero who belongs to it is active again. */
void
hero_exchange(int i)
{
    if (i == gh.active_hero)
        return;
    is_exchanging = TRUE;
    hero_park(&heroes[gh.active_hero]);
    gh.active_hero = i;
    hero_unpark(&heroes[i]);
    is_exchanging = FALSE;
}

/* before saving: bring what is kept elsewhere to where it is looked for;
   afterwards, or after restoring, undo it */
void
heroes_before_save(void)
{
    int i;

    if (gh.nheroes > 1)
        store_level_memory(&heroes[gh.active_hero]);
    for (i = 0; i < gh.nheroes; ++i) {
        level_timers_put(heroes[i].timers);
        level_lights_put(heroes[i].lights);
        heroes[i].timers = (timer_element *) 0;
        heroes[i].lights = (light_source *) 0;
    }
}

void
heroes_after_save(void)
{
    int i;

    for (i = 0; i < gh.nheroes; ++i)
        if (heroes[i].is_aside) {
            heroes[i].timers = hero_timers_take(i);
            heroes[i].lights = hero_lights_take(i);
        }
}

/* about the active hero */
void
hero_extra_get(struct hero_extra *extra)
{
    const struct hero *hero = &heroes[gh.active_hero];
    int i;

    (void) memset((genericptr_t) extra, 0, sizeof *extra);
    extra->is_gone = hero->is_gone;
    extra->is_aside = hero->is_aside;
    extra->aside_since = hero->aside_since;
    extra->aside_x = hero->aside_x;
    extra->aside_y = hero->aside_y;
    (void) memcpy((genericptr_t) extra->vanquished,
                  (genericptr_t) hero->vanquished, sizeof extra->vanquished);
    extra->m_id = gy.youmonst.m_id;
    if (uball && uball->where == OBJ_FLOOR)
        extra->ball_id = uball->o_id;
    if (uchain && uchain->where == OBJ_FLOOR)
        extra->chain_id = uchain->o_id;
    if (gm.multi >= 0)
        return;
    extra->helpless = gm.multi;
    for (i = SIZE(helpless_ends) - 1; i > 0; --i)
        if (helpless_ends[i] == ga.afternmv)
            break;
    if (!i && ga.afternmv)
        impossible("hero_extra_get: unknown afternmv");
    extra->afternmv = i;
    if (gm.multi_reason)
        (void) strncpy(extra->reason, gm.multi_reason, BUFSZ - 1);
    if (gn.nomovemsg)
        (void) strncpy(extra->nomovemsg, gn.nomovemsg, BUFSZ - 1);
    extra->p_aligntyp = gp.p_aligntyp;
    extra->p_trouble = gp.p_trouble;
    extra->p_type = gp.p_type;
    extra->stealoid = gs.stealoid;
    extra->stealmid = gs.stealmid;
    extra->corpsenm_digested = gc.corpsenm_digested;
}

void
hero_extra_put(const struct hero_extra *extra)
{
    struct hero *hero = &heroes[gh.active_hero];

    hero->is_gone = extra->is_gone;
    hero->is_aside = extra->is_aside;
    hero->aside_since = extra->aside_since;
    hero->aside_x = extra->aside_x;
    hero->aside_y = extra->aside_y;
    (void) memcpy((genericptr_t) hero->vanquished,
                  (const genericptr_t) extra->vanquished,
                  sizeof hero->vanquished);
    hero->ball_id = extra->ball_id;
    hero->chain_id = extra->chain_id;
    gy.youmonst.m_id = extra->m_id;
    /* find_mid() looks at this when they are parked */
    (void) memset((genericptr_t) &hero->proxy, 0, sizeof hero->proxy);
    hero->proxy.m_id = extra->m_id;
    hero->placed = hero->proxy;
    if (!extra->helpless)
        return;
    gm.multi = extra->helpless;
    if (extra->afternmv > 0 && extra->afternmv < SIZE(helpless_ends))
        ga.afternmv = helpless_ends[extra->afternmv];
    if (*extra->reason) {
        Snprintf(gm.multireasonbuf, sizeof gm.multireasonbuf, "%s",
                 extra->reason);
        gm.multi_reason = gm.multireasonbuf;
    }
    hero->nomovemsg = dupstr(extra->nomovemsg);
    gn.nomovemsg = *extra->nomovemsg ? hero->nomovemsg : (char *) 0;
    gp.p_aligntyp = extra->p_aligntyp;
    gp.p_trouble = extra->p_trouble;
    gp.p_type = extra->p_type;
    gs.stealoid = extra->stealoid;
    gs.stealmid = extra->stealmid;
    gc.corpsenm_digested = extra->corpsenm_digested;
}

/* what the active hero remembers; the list belongs to the hero from now on */
struct level_memory *
hero_memory(void)
{
    return heroes[gh.active_hero].memory;
}

void
hero_set_memory(struct level_memory *memory)
{
    heroes[gh.active_hero].memory = memory;
}

/* while a level is restored: a monster on it belongs to a parked hero;
   returns True for a steed, which isn't placed on the map */
boolean
hero_restores_monst(struct monst *mon)
{
    struct you *you;
    int i;

    for (i = 0; i < gh.nheroes; ++i) {
        you = &HERO(i, struct you, u);
        if (i == gh.active_hero || is_hero_out(i))
            continue;
        if (you->ustuck_mid == mon->m_id) {
            you->ustuck = mon;
            you->ustuck_mid = 0;
        }
        if (you->usteed_mid == mon->m_id) {
            you->usteed = mon;
            you->usteed_mid = 0;
            return TRUE;
        }
    }
    return FALSE;
}

/* and a ball or chain on the floor */
void
hero_restores_chain(struct obj *obj)
{
    int i;

    for (i = 0; i < gh.nheroes; ++i) {
        if (heroes[i].ball_id == obj->o_id)
            HERO(i, struct obj *, uball) = obj;
        if (heroes[i].chain_id == obj->o_id)
            HERO(i, struct obj *, uchain) = obj;
    }
}

/* The game has been restored, but for the levels of heroes other than the
   active one, which are still in their files. */
void
heroes_restored(void)
{
    int i, was_active = gh.active_hero;

    (void) recall_level_memory(&heroes[was_active]);
    for_each_hero(i) { /* reads the levels and places the proxies */
        hero_find_pointers();
        if (svc.context.polearm.m_id)
            svc.context.polearm.hitmon
                = find_mid(svc.context.polearm.m_id, FM_FMON);
        if ((uball != 0) != (uchain != 0))
            panic("heroes_restored: lost ball & chain of hero %d", i);
    }
    for (i = 0; i < gh.nheroes; ++i) {
        struct you *you = &HERO(i, struct you, u);

        if (heroes[i].is_aside && you->usteed_mid)
            you->usteed = find_mid(you->usteed_mid, FM_MIGRATE);
        you->usteed_mid = you->ustuck_mid = 0;
        heroes[i].ball_id = heroes[i].chain_id = 0;
    }
    for_each_hero(i) {
        hero_see_level();
        inven_inuse(FALSE);
    }
    hero_switch(was_active);
}

/* The moon changes the luck of heroes while a program runs.  That isn't
   saved, so moveloop_preamble() does it again; do the same for heroes who
   are set aside, whom it doesn't know. */
void
heroes_aside_luck(void)
{
    int i, change = (flags.moonphase == FULL_MOON) - (flags.friday13 != 0);

    for (i = 0; i < gh.nheroes; ++i)
        if (heroes[i].is_aside) {
            HERO(i, struct you, u).uluck += change;
            HERO(i, struct flag, flags).moonphase = flags.moonphase;
            HERO(i, struct flag, flags).friday13 = flags.friday13;
        }
}

#ifdef NH_TESTSEED
/* fill a variable with rubbish */
staticfn void
state_spoil(genericptr_t var, size_t size)
{
    (void) memset(var, 0x5a, size);
}

/* park the level and bring it back; then park the only hero, destroy what was parked, and bring the hero back; this
   must not make any difference to the game */
void
hero_swap_test(void)
{
    struct game_part shared;
    coordxy x, y;
    int i;

    level_park();
    if (!level_unpark(ledger_no(&u.uz)))
        panic("hero_swap_test");
    hero_park(&heroes[gh.active_hero]);
    game_part_save(&shared);
    all_hero_state(state_spoil);
    game_part_restore(&shared);
    for (i = 0; i < NUM_OBJECTS; ++i) {
        objects[i].oc_uname = (char *) 0;
        objects[i].oc_name_known = !objects[i].oc_name_known;
        objects[i].oc_encountered = !objects[i].oc_encountered;
        objects[i].oc_sell_minseen = objects[i].oc_buy_maxseen = 12345L;
    }
    for (i = 0; i < MAXDUNGEON; ++i)
        svd.dungeons[i].dunlev_ureached = -1;
    for (x = 0; x < COLNO; ++x)
        for (y = 0; y < ROWNO; ++y) {
            levl[x][y].glyph = 1;
            levl[x][y].seenv = 0x55;
            levl[x][y].waslit = !levl[x][y].waslit;
            svl.lastseentyp[x][y] = LAVAPOOL;
        }
    hero_unpark(&heroes[gh.active_hero]);
}
#endif /* NH_TESTSEED */

/*hero.c*/
