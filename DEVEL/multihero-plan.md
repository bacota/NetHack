# Plan: several heroes in one game

Status: being implemented on branch `multiplayer`, stage by stage (section 14).

## 1. Goal

One game, one dungeon, 2 to 6 heroes, each played by a person in their own web browser:

1. Turns work as they do now. Heroes and monsters spend movement points, 12 (`NORMAL_SPEED`) per
   action; heroes who can act do so, then monsters move, until nobody has 12 left; then a new
   turn starts for everybody.
2. Heroes can attack each other by every means that works on monsters: melee, missiles, wands,
   spells, potions, explosions.
3. Heroes can be on different levels. Every level with a hero on it is live: its monsters move
   every turn.
4. A game with one hero plays exactly as it does today, down to the same random numbers.
5. One server runs the game. JavaScript clients connect to it over WebSocket, and each receives only
   what its own hero knows. The first version has one kind of client, a terminal in the browser;
   later, players of the same game can use different kinds (8.7).
6. A game can be saved and later restarted, although its players come back at different times or
   not at all.

Branch: `multiplayer`, which starts from `NetHack-5.0` and has none of the `nhweb` work on `bruce`.

## 2. Decisions (change these before implementing if wrong)

- **Client-server from the first playable version.** There is no shared-terminal version.
- **The server is the native game**, an ordinary Linux build, one process per game. It holds the
  whole game, which therefore never reaches a browser. No WebAssembly anywhere.
- **The client reuses existing code.** NetHack's own terminal interface (`win/tty`) runs in the
  server and draws a separate screen for each hero. The browser shows it with xterm.js, a
  JavaScript terminal, and the small wrapper already written for the `bruce` branch
  (`nhweb/site/term.mjs`). Menus, prompts, status lines and `--More--` are the ones NetHack has now.
- **WebSocket carries everything after the page has loaded**, between the browser and a small Node.js
  *host* that starts the game processes.
- **Friends first.** Names are the only keys to a game (8.5). Real authentication comes later, behind one
  function. Until then the server is not for the open internet.
- **At most 6 heroes** (`MAXHEROES`, a build setting). It can be raised later if six turns out to be
  playable; section 11 says how far that goes without other changes.
- **Each player chooses their own hero** in the waiting room before the game starts (8.4). The number
  of heroes is fixed at that moment: places nobody took are dropped, and nobody joins a running game
  as a new hero.
- **Slow and absent players**: a time limit per action, off by default, and rules for players who
  leave (8.6).
- **A dead hero is out; the others play on.** The game ends when the last hero has died, quit,
  escaped or ascended. Ascending does not end the game for the others.
- **No bones** are written or loaded in a game started with more than one hero.
- **No tutorial** in such a game: it replaces the whole game state.
- **Killing a hero costs no alignment or luck** and gives normal experience.
- **Pets belong to the hero who tamed them.** Peacefulness is not per hero: a monster angered by
  one hero is hostile to all.
- **One quest per role.** Heroes of different roles have separate quests; heroes of the same role
  share one (section 11).
- **Each hero has private knowledge**: map memory, discovered object types, type names, dungeon
  overview, deepest level reached, monsters vanquished, options. `#chronicle` shows a hero only the
  entries about themselves. Knowledge stored on an object or trap itself (`bknown`, `dknown`,
  `tseen`) is shared; separating it would touch every use for little gain.
- **Only the terminal parts know about terminals.** The turn loop, the host's game logic, the
  control channel and saved games must work with any kind of client. Terminal knowledge stays in
  `win/tty`, one host module and one client module.
- **Each player has their own symbol set and colours.**
- **One action at a time.** While one player is choosing a command or answering a prompt, the game
  waits. Keys the other players type meanwhile are queued for their next turn.

## 3. Approach

The core assumes one hero almost everywhere. `src/`, `include/` and `win/` contain about 8,800
uses of `u.`, 1,100 of `youmonst` and 490 of `invent`, over 102 source files, and most of the text
says "you". Passing a hero pointer through all of it would be a rewrite that could never be merged
with upstream again.

Instead:

- **`u`, `gy.youmonst`, `gi.invent` and the rest always mean the *active* hero.** The others are
  *parked*: their state is copied into a `struct hero`. `hero_switch(i)` parks one and activates
  another. Existing code keeps working because it only ever sees one hero. The tutorial already
  does a small version of this: `nhl_gamestate()` (`src/nhlua.c:1717`) stashes and restores `u`,
  the inventory, discoveries and spells.
- **A parked hero on the current level is represented on the map by a proxy**, a `struct monst`,
  so that `m_at()` finds it and code that acts on monsters works on it.
- **When something acts on a hero, that hero is made active first.** A monster attacking Bob runs
  the existing `mattacku()` with Bob active.
- **Only one level is loaded, as now: the active hero's.** The other levels with heroes are parked
  in memory like the heroes are (section 9). A level without heroes is in its file, as now.

Terms used below: the *active* hero is the one in `u`; the *acting* hero is the one whose command
is running; the *engine* is the game process; the *host* is the Node.js program around it.

## 4. Hero state: new `src/hero.c`, `include/hero.h`

### 4.1 `struct hero`

`gh.heroes[MAXHEROES]`, with `gh.nheroes` and `gh.active_hero`. Parked copy of:

| Group | Contents |
|---|---|
| Hero | `u`, `gy.youmonst`, `ubirthday`, `gu.urole`, `gu.urace`, `gu.unweapon`, `svp.plname`, `svp.pl_character`, pet names |
| Inventory | `gi.invent`, `uarm`…`uquiver`, `uskin`, `uball`, `uchain`, `gl.lastinvnr` |
| Current activity | `gm.multi`, `gm.multi_reason`, `gm.multireasonbuf`, `gn.nomovemsg`, `ga.afternmv`, `go.occupation`, `go.occtime`, `go.occtxt`, `gc.command_queue`, `gc.command_count`, `gc.cmd_key`, `gl.last_command_count`, `gx.xlock`, `gt.trapinfo`, `gp.p_trouble`/`p_type`/`p_aligntyp`, `gd.dfr_pre_msg`/`dfr_post_msg`, `gp.pending_terrain_effects`, `mvl_wtcap` and `mvl_change` from `allmain.c` |
| Knowledge | `svs.spl_book`, `svd.disco`, `artidisco`, per-type `oc_name_known`/`oc_uname`/encountered flags, `svm.mapseenchn`, `dunlev_ureached` of each dungeon, kills per monster type (new; `mvitals[].died` stays game-wide), map memory (4.3) |
| Screen | `gg.gbuf`, `gg.gbuf_start`, `gg.gbuf_stop`, `gb.blstats` and the other status-line state in `botl.c`, `disp`, `gt.toplines`, `gp.prevmsg`, `gs.saved_plines`, what the hero can see (`gv.viz_array`, `gv.viz_rmin`, `gv.viz_rmax`, `gv.vision_full_recalc`) |
| Interface | `windowprocs`, the `WIN_*` ids and the interface's private state (7.1) |
| Symbols | `gs.symset`, `gs.showsyms`, `gc.currentgraphics`, `gp.primary_syms`, `gr.rogue_syms`, `go.ov_primary_syms`, `go.ov_rogue_syms`, `gs.sym_customizations`, `gg.glyphmap_perlevel_flags`, the glyph map (below) |
| Options | `a11y`, key bindings (`gc.Cmd`, `gc.cmd_bind`), `ga.apelist`, `gm.menu_colorings`, `gp.plinemsg_types`, `gw.wsettings`, status highlights, `allopt`, `opt_set_in_config` and `roleoptvals` in `options.c` |
| Other | `flags`, `iflags`, `svc.context`, delayed killers (`svk.killer.next`), `go.oldcap`, `gw.wailmsg`, `gh.hero_seq`, trail in `track.c` |

`flags`, `iflags` and `svc.context` mix hero and game data. Swap them whole, then copy the
game-wide fields forward from the outgoing copy:

- `flags`: `debug`, `explore`, `moonphase`, `friday13`, `ins_chkpt`, `bones`.
- `iflags`: `debug_fuzzer`, `fuzzerpending`, `sanity_check` and the other `debug_*` fields,
  `vision_inited`, `purge_monsters` (a count for the loaded level), `in_lua`, `in_parse`,
  `in_dumplog`. Per hero, although they look like program state: `window_inited`, `raw_printed`,
  `term_gone`, `save_uswallow`, `save_uinwater`, `save_uburied`, `last_msg`.
- `svc.context`: `ident`, `no_of_wizards`, `current_fruit`, `rndencode`, `made_amulet`,
  `mon_moving`, `bypasses`, `tribute`.

`gg.gbuf` is large; make it a pointer to the active hero's array instead of copying it.

The other heroes start as copies of the first one's state, made before the options are read
(`heroes_create()`). At that moment the state is blank, and the only pointers in it that lead to
something that changes later are `gg.gbuf` and the glyph map; each hero gets their own of both.

**Glyph map.** `glyphmap[]` turns a glyph into a symbol number, colour and tile. The `color` option,
custom colours and UTF-8 symbols are all built into it, so each hero needs their own, about 300 KB.
Hero 0 keeps the existing array, and the uses of it (about 25, in 6 files of `src/`) go through a
pointer that `hero_switch()` changes. The copies for the other heroes are made before any
customisation, so they share nothing, and get the tile numbers after `shuffle_tiles()` has run.

**The Rogue level** has its own symbols, which `goto_level()` switches on and off for the whole
program (`src/do.c:1686`). As the symbols are per hero, a hero there no longer affects one
elsewhere.

The implementer must go through every field in `decl.h` and `struct instance_flags`, and every
`static` variable in `src/`, **including those inside functions**, and classify it as hero, level,
game or scratch. Record the result as a table in a comment at the top of `hero.c`. Statics inside
functions are easy to miss; known ones are in `spoteffects()` (`hack.c`), `swallowed()`,
`under_water()` and `under_ground()` (`display.c`), `eat.c`, `botl.c`, `track.c` and `ball.c`.
Anything missed shows up as one hero's state leaking into another's; the swap test (13.2) is there
to catch that.

**Identity.** Today `gy.youmonst.m_id` is always 1, and light sources are saved by that id. Hero 0
keeps 1; the others get an id from `next_ident()` when the game starts. `set_uasmon()`
(`src/polyself.c:72`) must stop resetting it to 1, and `find_mid()` (`src/light.c:376`), which knows
only id 1, must look for all heroes.

`savenames()` writes `objects[]` whole. Only the knowledge fields are per hero; the shuffled
descriptions are not.

### 4.2 `hero_switch(int i)`

1. Return at once if `i` is active. This keeps one-hero games free of side effects.
2. Park the current hero and place their proxy, if they are on this level.
3. Remove hero `i`'s proxy, applying anything pending on it (5.2), and restore their state.
4. Restore role-dependent globals that `role_init()` sets: `objects[SPE_LIGHT].oc_skill`. Do not
   call `role_init()` itself; it uses the RNG and resets quest data.
5. Re-point a polymorphed hero's light source.
6. If anything that blocks sight has changed on the level since hero `i` was last active, set their
   `vision_full_recalc`. `block_point()`, `unblock_point()` and moving lights therefore mark every
   hero on the level, not only the active one.
7. Switch the interface (7.1).

It prints no message and uses no random numbers. `hero_visit()`/`hero_visit_end()` wrap it for "act on Bob,
then return to Alice", and nest.

It must not be called while the active hero has an object in flight, unless that object is
independent of the hero. `gt.thrownobj`, `gk.kickedobj` and `gc.current_wand` stay with the
acting hero's action and are not parked.

### 4.3 Map memory

What a hero remembers of a level is in `levl[x][y].glyph`, `.seenv` and `.waslit`, plus
`svl.lastseentyp`. Keep a list per hero, keyed by ledger number, of these four arrays, and swap
them on `hero_switch()`. That is about 13 KB per switch, which is negligible.

A hero entering a level someone else made needs an empty memory and an `init_mapseen()` entry in
their own overview; today that happens only in `mklev()` (`src/mklev.c:1588`).

Level files contain the same arrays, and the trail from `track.c`. With several heroes the copies
in the file are ignored: after `getlev()`, put the active hero's own back.

### 4.4 Starting a game

`newgame()` assumes one hero. With several, in this order, which for one hero is today's:

1. The common start, up to `init_objects()`.
2. `role_init()`, split in two. The hero part (role, race, gender, alignment, gods) runs for each
   hero. The quest part (changes to `mons[]` for leader, guardians and nemesis, and their genders)
   runs once per different role, with the alignment of the first hero of that role.
3. `init_dungeons()` with a quest per role (section 11), and `init_artifacts()` once.
   `hack_artifacts()` must apply its role changes for every role in the game, and free Excalibur
   from its Knight-only rule if any hero is not a Knight.
4. `u_init_misc()` for each hero. It also clears `urealtime`, which belongs to the game: do that
   once.
5. `mklev()` once. Hero 0 is placed on the up stairs as now, then the other heroes, then the pets,
   each hero with their own map memory. Six heroes with pets need 12 squares, more than some rooms
   have, and `enexto()` doesn't check that a square can be reached. So take the nearest free squares,
   without traps, that are connected to the stairs: `selection_floodfill()` with a check that passes
   doors but not secret doors or secret corridors. Only if those run out, use `enexto()`.
6. For each hero: starting inventory and attributes, then skills, legacy text and welcome message.

The `reroll` option is refused in a game with several heroes.

The moon phase and Friday 13th change `Luck` in `moveloop_preamble()`, and saving takes it back
(`src/save.c:145`). Do both for every hero, including those set aside.

Restoring a game runs the quest part of `role_init()` and `hack_artifacts()` for every role too,
because neither `mons[]` nor those artifact fields are saved.

### 4.5 Keeping every screen up to date

`newsym()` draws for the active hero only, and so do its roughly 470 callers. If Alice opens a door
or a monster walks past while Bob isn't active, nothing tells Bob's screen. Recalculating what Bob
can see isn't enough either: `vision_recalc()` redraws only squares that came into or went out of
sight.

So after each action, also one that takes no time, and after the monsters have moved,
`heroes_refresh()` does this for every hero on the level: switch to them, recalculate their vision, call `newsym()` for each square they
can see, then `see_monsters()`, the status line, and flush. Only what changed is sent, because
`show_glyph()` compares with the hero's own `gg.gbuf`; that holds for every kind of interface. It
must not use random numbers other than the display RNG (`rn2_on_display_rng()`, for
hallucination).

A game with one hero never calls it.

## 5. Heroes as targets

### 5.1 The proxy

One `struct monst` per hero, allocated at game start. `is_hero_proxy(mtmp)` compares against at
most `MAXHEROES` pointers, so no field is added to `struct monst`.

- It is **on the map grid but not in `fmon`**. The 158 places that use `fmon` then never move it,
  heal it, migrate it or save it. Loops that should affect heroes are handled explicitly (5.4).
- It copies from the hero: position, `data`, level, HP, invisibility, blindness, confusion,
  stun, paralysis, speed, trapped state, resistances (`mintrinsics`).
- It carries no `minvent`. The real inventory stays parked.
- It is never written to a level file: remove proxies before `savelev()`, replace them after
  `getlev()`.
- A swallowed hero has no proxy on the map; the engulfer occupies the square.

`find_mac()`, `resists_magm()`, `resists_blnd()`, `resist()` and the name functions in
`do_name.c` get a proxy case that reads the parked hero (`u.uac`, properties, name). Another hero
is named "Bob", or described as an invisible or unseen monster would be.

### 5.2 Settling

Existing code changes the proxy directly; for example, there are 43 `mhp -=` sites. After each
such action, `hero_settle(i)` compares the proxy with the values it was given and applies the
differences to the hero through the normal functions, with that hero active:

| Change on the proxy | Applied to the hero as |
|---|---|
| lower `mhp` | `losehp()`, killer "Alice the Valkyrie" |
| `mcanmove`/`mfrozen`, `msleeping` | `nomul(-n)` with a reason |
| `mblinded`, `mconf`, `mstun` | `make_blinded()`, `make_confused()`, `make_stunned()` |
| speed | intrinsic or temporary `Fast` |
| position | `u_on_newpos()`, then the usual arrival effects |

### 5.3 Redirects

Some functions do something to a monster that has a different hero version. At the top of each,
if the target is a proxy, do the hero version with that hero active:

| Function | Redirect |
|---|---|
| `mondead`, `mondied`, `mongone`, `monkilled`, `xkilled`, `monstone` | hero death (section 10); the killer gets experience |
| `mattackm` (monster or pet attacks proxy) | `mattacku()` |
| `dobuzz` reaching a proxy | the `zhitu()` branch |
| `bhitm` (wands, spells) | hero effects, reusing `mbhitm()` and `zapyourself()` cases |
| `potionhit`, `cancel_monst` | same function with `&gy.youmonst` |
| `newcham` | `polyself()` |
| `mon_adjust_speed`, `sleep_monst` | hero equivalents |
| `rloc`, `mnexto`, `u_teleport_mon` | move the hero |
| `migrate_to_level` | `schedule_goto()` for that hero |
| `setmangry`, `wakeup` | nothing |
| `explode` | today it treats the hero's square specially; do this for each hero in range |

A monster's `malign`, the alignment gained or lost by killing it, is worked out for whoever was
active when it was created. With several heroes, call `set_malign()` again in `xkilled()` with the
killer active, before `malign` is used.

Melee needs no redirect: `do_attack()` and `hmon()` run against the proxy with the attacker
active, then settle. `mhitm_ad_*()` in `uhitm.c` (polymorphed attackers) already have separate
"hero attacks monster" and "monster attacks hero" branches; use the second for special damage.

What a hero's own functions need to know about the other hero (resistances, armor class,
reflection) is asked of them by visiting them too, because a proxy has no inventory. A visit sets
`mon_moving`, since what happens isn't the visited hero's own doing. An attack by a polymorphed hero
is, for the other hero, an attack by a monster: `damageum()` calls `hitmu()` with the attacker's
proxy.

Not supported at first, refused with a message: grabbing or engulfing a hero, stealing from a
hero, riding, saddling, leashing or taming a hero.

Moving into another hero asks "Really attack Bob?" under the existing `confirm` option, unless `F`
was used. Heroes never swap places. When a hero arrives on an occupied square, the arriving one
is moved aside; `u_collide_m()` handles this.

### 5.4 Effects that loop over `fmon`

Check each of the 158 uses. Most are right to skip heroes. These need a proxy pass: `see_monsters()`
(telepathy, warning), monster detection, waking and scaring (horns, drums, scroll of scare
monster), and turn undead against a polymorphed hero.

### 5.5 Whom a monster goes for

In `movemon_singlemon()`, before anything looks at `u`, call `hero_switch(choose_hero(mtmp))`:

1. The only hero on the level, if there is one: return immediately, no random numbers.
2. The hero it is holding or carrying (`u.ustuck`, `u.usteed`).
3. A pet's owner; a shopkeeper's debtor; a vault guard's prisoner.
4. The nearest hero it can see, otherwise the nearest. Ties go to the lowest number.

`set_apparxy()`, `m_move()`, `dog_move()` and `mattacku()` then run unchanged. The acting hero's
context is restored after `movemon()`. `mcalcdistress()` uses `choose_hero()` in the same way, so
that messages about lycanthropes and shape changers go to the nearest hero.

`movemon_singlemon()` stops all monsters when `u.utotype` says the hero is about to leave the level,
and `movemon()` then moves the hero. With others on the level, the rest of the monsters go on, not
targeting the departing hero, and `deferred_goto()` runs afterwards for each hero who has
`utotype` set.

`dochugw()` interrupts only the active hero's occupation. After a monster moves, repeat its check
for the other heroes on the level.

Pet ownership: add `uchar owner` to `struct edog`, set in `initedog()`. For anyone else the pet
counts as a peaceful monster in `do_attack()`, displacement and `keepdogs()`.

## 6. The turn loop: `src/allmain.c`

### 6.1 Split `moveloop_core()`

First a pure refactoring, with no change in behaviour, into:

- `hero_input_phase()`: from "once-per-player-input" to the end. One command or one step of an
  ongoing action.
- `hero_took_time()`: the "once-per-hero-took-time" block.
- `level_new_turn()`: `mcalcdistress()`, monster movement allotment, `maybe_generate_rnd_mon()`,
  ageing regions, bubbles, fumaroles, storms, `dosounds()`.
- `hero_new_turn()`: `u_calc_moveamt()`, `settrack()`, `nh_timeout()`, regeneration, hunger,
  teleportitis, searching, being inside a region, and the rest.
- `game_new_turn()`: `svm.moves++`, the turn limit (which now ends the game for every hero), the
  Lua per-turn hook.

Two functions mix these and need splitting:

- **`run_regions()`** ages each region, then applies it to the hero and to monsters. Ageing must
  happen once per turn, the hero part once per hero. Whether the hero is inside, and whether the
  hero caused it, are bits in `player_flags` on the region: make the first one bit per hero, and
  the second a hero number, so that a gas cloud's kills are credited to the right one.
- **`nh_timeout()`** calls `run_timers()` at the end, but returns early while the hero is praying.
  With several heroes, one who prays would hold up everybody's timers, so call `run_timers()`
  separately. With one hero, keep today's delay.

The current order interleaves these. **Keep the current order of calls**, for one hero exactly;
where hero and level steps alternate, loop over the heroes at that step.

### 6.2 New loop

`moveloop_core()` stays for games with one hero. With several, `heroes_round()` is one round:

```
every hero who has movement left, in order, whatever their level: one action
                                               (free actions don't end it)
on every occupied level: movemon()
if no hero and no level has movement left:     (heroes_new_turn())
    on every occupied level: what falls or comes from other levels arrives, level_new_turn()
    svm.moves + 1
    for each hero: hunger, regeneration, nh_timeout() and the rest (hero_new_turn() and others)
    on every occupied level: timers, regions, storms, bubbles
```

**All levels are in the same turn all the time.** A hero with many moves waits for nobody on another
level, except at the end of the turn. So `svm.moves` is never set back, and no level ever needs to
catch up while it is occupied.

Helpless heroes are skipped; occupations, counts and running advance one step per action, because
that state is per hero (4.1).

### 6.3 Changing levels in mid-turn

`goto_level()` runs only between actions (`heroes_change_levels()`), also for heroes who are sent away
by what others do. As every level is in the same turn, nothing else is needed: whoever arrives goes on
with the movement they have left, and the monsters of a level that was empty have none until the next
turn, as today.

### 6.4 Timers

A parked level takes its timers and light sources along, except for those of objects and monsters
that aren't on it. So the global lists always contain those of the loaded level and of all heroes'
packs. `run_timers()` runs those of the loaded level and those that belong to a hero, wherever they
are, with that hero active, which loads their level. It is called once for each occupied level.
`get_obj_location()` and `obj_is_local()` treat `OBJ_INVENT` as "the owner's", not `u`'s; light
sources depend on that. An item in a parked hero's pack is not in the active hero's: `carried()` and
the other checks for `OBJ_INVENT` need care for the same reason.

## 7. One interface per hero

The core draws and asks through `windowprocs`, a table of about 50 functions: show a map square,
offer a menu, ask a question. Today there is one for the whole program. In server mode each hero has
their own, so that players can have different kinds of client. For now `win/tty` is the only one.

### 7.1 Switching interfaces

An interface's state is parked and restored like the rest of the hero's state (4.1), so
`hero_switch()` needs no second mechanism:

- `windowprocs` is in the hero's list. It is a copy for each hero, as it must be, because the core
  changes `wincap2` while running (`src/windows.c:983`). So are the core's `WIN_*` ids and the size
  of the screen.
- Each interface that can be used with several heroes lists its own variables in `xxx_hero_state()`
  functions, as the core's files do. A hero with another interface has them too, unused.
- The descriptors for input and output are in `herosrv.c`, in a slot per hero.

`hero_switch()` must not call `choose_windows()`, which shuts the previous interface down. The core's
checks of `WINDOWPORT()` and `wincap` then answer for the active hero without being changed.

Two rules follow:

- A hero's options are read after their interface is in place, because some are accepted only if
  `windowprocs` supports them. `windowtype` is never accepted from a player.
- Never switch heroes between `dump_open_log()` and `dump_close_log()`, which keep a single backup of
  `windowprocs`.

### 7.2 Waiting for a player: `hero_wait()`

One function in `herosrv.c` is the only place where the engine waits. Every interface function that
needs an answer (a key, a menu choice, yes or no, a line of text) gets it there. It flushes every
hero's output, tells the host whom it is waiting for, and then waits with `poll()` for input from
that hero or a message from the host. It returns the input, or "cancelled".

When cancelled, an interface gives the answers of `hup_procs`, the core's own interface that does
nothing (`src/windows.c:563`): escape, no menu choice, the default for a question.

**Heroes played automatically.** For such a hero, `hero_wait()` returns "cancelled" at once inside
any prompt, and at the command prompt the engine passes the turn itself. The host must not do this by
sending keys: not every client sends keys, key bindings differ, and `s` is refused while a hostile
monster is near (`cmd_safety_prevention()`), so the game would wait for ever. Endless cancelling is
safe, because the core already copes with it when a player's terminal has gone.

When every hero is played automatically, the game stands still at the command prompt instead.
Otherwise nothing would slow it down, and the heroes would starve within a second.

### 7.3 The terminal interface: `win/tty`

The tty port reads keys with `tgetch()` (a macro for `getchar`) and writes to `stdout`, through
`xputc()`/`xputs()` in `win/tty/termcap.c` and a few direct calls. In server mode:

- **State.** The port's per-screen variables are part of the hero's state (7.1): `wins[]`,
  `ttyDisplay`, clipping, the status-line arrays, the permanent inventory state and message snapshot
  in `wintty.c`/`topl.c`, `morc`, and the size (`LI` and `CO`). The escape sequences in `termcap.c` are the same for everybody, so a terminal client has to
  understand xterm's.
- **Output.** Replace `stdout` in the port with `tty_out`, a `FILE *` for the active hero. It is
  `stdout` in a normal game. The port writes a bare newline and expects the terminal driver to go
  back to the first column; there is no driver here, so clients must do it (xterm.js: `convertEol`).
- **Input.** `tgetch()` becomes a function that calls `hero_wait()` and returns escape when
  cancelled. In a normal game it is `getchar()` as now.
- **Terminal setup.** `TERM=xterm`, no `termios` calls or `SIGWINCH`. The size is stored per hero but
  is 80 by 24 for everybody at first.
- **Start-up checks.** `getlock()` insists on a real terminal and may ask what to do about an old
  game (`sys/unix/unixunix.c`, `SELF_RECOVER`). Skip both; the host always gives the engine a clean
  directory (8.2).

### 7.4 Server mode: `sys/unix/herosrv.c`

It holds the start-up code, `hero_wait()`, and the descriptors: a pair per hero, and a **control
channel**. A hero's pair carries whatever their interface and client understand, terminal bytes for
now. The control channel is the same for every kind of client, one line per message, JSON from
the engine and plain words to it, so that it needs no JSON parser:

| Direction | Messages |
|---|---|
| Engine to host | waiting for hero N (at the command prompt, or inside a prompt; whether they were attacked since the last time; their keys for the arrow keys), hero N has been quiet for K turns, new turn, hero died or left (with the file of their end-of-game text), proposal to save, checkpoint written, saved |
| Host to engine | play hero N automatically, or stop doing so; write a checkpoint; save and stop; set hero N aside; hero N is back; result of a vote |

`program_state.input_state` already tells the command prompt (`commandInp`) from other input.

The engine acts on other host messages only at the command prompt or the start of a turn. If the
host needs it while it waits inside a prompt, the host has that hero played automatically until the
engine reports the command prompt. If the control channel closes, the host has died: the engine
saves the game the same way and exits.

`nethack --server=FILE` starts a new or saved game; the host writes FILE with the heroes' names,
roles, races, genders, alignments, options, kind of interface and screen size. The last three are
read again when a saved game starts, because most display options aren't saved.
`player_selection()` is skipped. Messages printed before a hero has an interface go to a log.

Messages about what happens to a hero go only to that hero. For heroes on the same level who can
see it, add explicit messages for: a hero attacking another, a hero dying, arriving and leaving.
Other hero actions are visible on the map but not described.

Disabled in server mode: shell escape, suspend, external pager, mail, writing or editing files on
request, hangup handling, and wizard mode except on development servers. A player's options text is
accepted only for a listed set of display and play options, because the option parser was written
for trusted files.

## 8. Server and client: new top-level `multihero/`

```
multihero/
  server/    host.mjs      HTTP + WebSocket, lobby, game list
             game.mjs      one game: process, players, timers, saving
             identity.mjs  who is this connection?
             clients/      one module per kind of client; at first terminal.mjs
  client/    index.html, app.mjs, style.css
             term.mjs      the terminal client
  test/
```

### 8.1 What is reused

| Part | Source |
|---|---|
| Interface: map, menus, prompts, status | `win/tty`, in the server |
| Terminal in the browser | xterm.js (MIT), pinned in `package-lock.json` and served locally |
| Keys, colours, font size | `term.mjs`, `style.css` and parts of `index.html` from `bruce:nhweb/site/` |
| Static file server, browser tests | patterns from `bruce:nhweb/devserver.mjs` and `nhweb/tests/browser/` |
| Copy of each screen on the server | `@xterm/headless` and `@xterm/addon-serialize` |

Copy the files from `bruce` one by one (`git show bruce:PATH`) without merging the branch; its
commits also contain the bones work. In `term.mjs`, replace the two connections to the WebAssembly
game: `output()` gets bytes from the socket, and typed keys go to the socket instead of
`nextKey()`. Two details in it need changing:

- It treats output as latin1. Pass the bytes to xterm.js as they are, which reads them as UTF-8.
  Plain, DECgraphics and UTF-8 symbol sets then work; refuse IBMgraphics for this client.
- It turns arrow keys into `hjkl`, which is wrong for a player who uses `number_pad`. The
  engine says which keys go in the four directions, and `terminal.mjs` translates.

New client code is only `app.mjs` and its forms in `index.html`: opening the socket, the new-game page,
the waiting room with the choice of hero, votes, and a line above the game showing whose turn it is
and the time left. It doesn't touch the terminal itself, so another kind of client can use it too.

### 8.2 Host

Plain Node.js, with `ws` and the two xterm packages. Each game is a child process with its files in
`games/<id>/`, so a crash or endless loop stops only that game. `NETHACKDIR` points the engine at
that directory, which has links to the shared read-only files (`nhdat`, `symbols`, `license`) and
its own `save/`, `record` and logs; the host collects finished games into one score list. All games
run as the same Unix user, so set `PERS_IS_UID=0` in `sysconf`.

`game.mjs` leaves everything that depends on the kind of client to a module in `clients/`, with four
functions: take output from the engine, take a message from the client, restore the view of a
client that connects, and discard input that was typed ahead. `terminal.mjs` is the only one now.

The host decides which hero a connection plays from its identity; a client never names a hero in a
message. It limits message size and rate, and checks the `Origin` header.

### 8.3 Protocol

One WebSocket per player. **Text messages are JSON** and the same for every kind of client:

| Direction | Messages |
|---|---|
| Server to client | `hello` (name of the game, place, protocol version, engine build), `lobby` (places, heroes, who is connected), `waiting` (whose turn, time left), `vote`, `ended` (with the end-of-game text), `idle` (when the game will stop), `error`, `pong` |
| Client to server | `join` (names of the game and, to come back, of the hero; kind of client), `hero` (name, role, race, gender, alignment, options), `start`, `vote`, `chat`, `stay` (the player is still there), `ping` |

**Binary messages belong to the kind of client** given in `join`. For the terminal they are terminal
bytes, in both directions. The host answers `error` if it doesn't know the kind, if the game's
engine build has no interface for it, or if the game is running and the hero's interface is of
another kind.

The rest is what `terminal.mjs` does:

- **Typing ahead.** Keys typed out of turn wait there and are passed on when the engine waits for
  that hero, as in a terminal. Keys left over when a new prompt opens can answer it by accident; they
  are therefore dropped when the engine reports that the hero was attacked.
- **Reconnecting.** It also feeds each hero's output to a headless terminal. A client that connects
  gets its serialised screen, then live output. The engine isn't involved and doesn't know that
  anyone left.
- **Slow clients.** Once more than a screenful (4 KB) waits to be sent, further output for that client
  is left out. When the rest is on its way, the client gets its serialised screen as it is by then. A
  message that has been handed to the operating system can't be taken back.

### 8.4 Creating a game

1. The landing page lets a player create a game, join a new one or rejoin one. To create one, they give
   its name, the number of places (1 to `MAXHEROES`), and the settings: the time limit per action
   (8.6) and who must be present for a restart (12.3). The page sends this as `POST /api/play`;
   `shared/requests.mjs` decides, and makes the game in the state *gathering* (12.3).
2. The creator then joins it like everybody else, by its name. The first place normally is the
   creator's, because they come first. A player without a hero has a place only while connected.
3. Each player chooses name, role, race, gender, alignment and, if they like, an
   options text. Everything but the name can be left to chance. Everybody in the waiting room sees the
   choices, and a player can change theirs until the game starts. Roles may repeat, names may not.
4. The game starts when every place has a hero and all their players are connected.
5. The creator can start it earlier, once they have a hero themselves. **Places without a hero are
   dropped**, and nobody else can join. A hero whose player isn't connected is created and set
   aside at once (9.1), until the player comes.

If everybody leaves, the game goes on waiting. One that hasn't started is deleted when nobody has
connected for 7 days.

The rules for heroes stay in the engine. A new option in `src/earlyarg.c`, `--dumproles`, beside
`--dumpenums`, prints `MAXHEROES` and the valid combinations of role, race, gender and alignment as
JSON. The host reads it once per engine build, sends it to the waiting room, checks each choice
against it, and fills in what was left to chance. The engine checks again when it reads the start
file (7.4).

A name is 1 to 31 letters and digits; NetHack would read a `-` as the start of a role
(`plnamesuffix()`). The client shows names and chat as text, never as HTML.

### 8.5 Identity

`identity.mjs` exports one function, `identify(message)`, which says for a `join` message which game
is meant, and which hero if the player comes back. For now it just believes the names. Whoever knows
the names of a game and a hero is that hero's player; a second connection for the same hero replaces
the first. Names of games are compared without regard to case or repeated spaces, and are free again
when the game has ended, or after a week if it has no saved game.

Real authentication later replaces this function and adds a step that ties a hero to an account.
Encryption is left to a reverse proxy.

### 8.6 Slow and absent players

- **Time limit per action** (set at creation, off by default). On expiry the engine plays the hero
  automatically (7.2) until their next command.
- **Disconnected.** The game waits for a grace period, 2 minutes by default, then the hero is played
  automatically until the player is back. They can be attacked, so leaving doesn't get anyone out
  of a fight.
- **Vanished.** A computer that sleeps or loses its network doesn't close the connection. The host
  sends a WebSocket ping every 30 seconds, which browsers answer by themselves, and ends a connection
  that hasn't answered by the next one. Then the grace period begins. A page can neither send such
  a ping nor see one, so it has a message of its own, `ping`, which the host answers with `pong` at
  once. The page sends it every 10 seconds while it is visible, when it becomes visible and when the
  network is back. Without an answer in 5 seconds it makes a new connection.
- **Set aside.** After 20 consecutive such turns with no hostile monster or hero in view, which the
  engine counts, the hero is taken off the map and no time passes for them. Otherwise they would
  starve while the others play on. They return when the player does (9.1).
- **Nobody connected**: the game is saved and stopped (12.2).
- **Nobody makes a move** for 15 minutes: the same, with a warning 5 minutes before. A move is a key, a
  choice, a vote, a chat message or `stay`, but not a ping. The connections are closed with the reason
  `idle`, after which the pages don't connect again by themselves.
- **Who is missing** is visible to all players.

### 8.7 Adding another kind of client later

Nothing here is built now; it is what the design has to leave room for. A graphical client, for
example, needs three parts:

1. An interface in the engine, registered as in 7.1: a `struct window_procs` whose functions send
   messages and wait with `hero_wait()`. `win/shim/winshim.c` shows the full set.
2. A module in `server/clients/`.
3. The client itself. It can use `app.mjs`, identity, votes and the waiting room as they are.

Rules for such an interface:

- **Never send glyph numbers.** An object's glyph is its real type, even when the hero hasn't
  identified it (`objnum_to_glyph()`), so anyone reading the messages would know every potion. Send
  the tile number, which follows the shuffled description, and the character, colour and flags.
- **Never send menu identifiers**, which are pointers. Send the line number and look it up in the
  engine.
- Text can contain encoded glyphs (`encglyph()`). Decode them in the engine.
- Tile numbers need an engine built with `TILES_IN_GLYPHMAP`, and belong to one build (12.4).
- Number each question and quote the number in the answer, so that a late answer can't reach the
  next question.

**Restoring the view** is the main difference from a terminal. Either the host's module keeps its own
copy of map, windows and open question, or the interface sends them again from its own state. The
second needs one new control message, handled in `hero_wait()`; it involves no game state.

**Changing the kind of client.** From one session to the next, this works by itself, because a saved
game contains nothing about the interface. In a running game it can be done at the command prompt:
close the old interface, open the new one, `docrt()`. That is left for later.

## 9. Levels

- **Parked levels.** `level_park()` copies the level's variables (`svl.level`, rooms, doors, traps,
  regions, `fmon`, `fobj` and so on, listed in the `xxx_level_state(fn)` functions next to the heroes'
  lists) into a buffer and clears them, and `level_unpark()` puts them back. Nothing is written or
  allocated anew, so all pointers into the level stay valid, everything keeps its order, and none of
  the side effects of leaving and entering a level can happen. An earlier version of this plan
  swapped levels through files; that needed ids instead of pointers for every hero, a special mode of
  `savelev()` and `getlev()`, and a write and a read per level and turn.
- **The loaded level is always the active hero's**: `hero_switch()` changes it when needed.
  `for_each_hero(i)` goes through all heroes of the game, `for_each_hero_here(i)` through those on the
  loaded level. In a loop of the second kind nothing may change levels. `occupied_levels()` and
  `level_activate()` go through the levels.
- **A level without heroes is dormant**: in its file, as in a game with one hero. That happens in
  `goto_level()`, or in `level_make_dormant()` when the last hero there leaves the game.
- **Pointers into the level.** `u.ustuck`, `context.polearm.hitmon`, `victual.piece`, `tin.tin`,
  `spbook.book`, `gx.xlock.box` and `gt.trapinfo.tobj` of the hero who leaves are cleared, the food and
  book with their ids kept. If an object goes away or into somebody's pack, the others forget it
  (`heroes_forget_obj()`).
- **Checkpoint.** In server mode, complete saves (12.1) take the place of `savestateinlock()`.
- **`goto_level()`**: only the departing hero's followers go. If other heroes stay, the old level is
  parked. If the target is occupied, it is unparked, and somebody who arrives where another one stands
  gets the nearest free place.
- **Endgame.** Entering the Planes deletes every other level and all migrating monsters. Do that
  only when no hero remains in the dungeon.
- **Planes for the second hero.** They arrive on a level whose bubbles have moved since it was made.
  If there is none left where one arrives, they get a place somewhere else.
- **Migration.** `losedogs()` and `obj_delivery()` run at arrival, and also at the start of an
  occupied level's turn, so that things falling from above reach heroes already there.
- **Cost.** Six heroes who travel take about 5 ms per turn altogether, against 4 ms if they stay
  together (fuzzer with its sanity checks, 5,000 turns, 3 games each).

### 9.1 Heroes set aside

A hero who is set aside (8.6, 12.3) is parked with no proxy and is on no level. If they were the
only one there, the level becomes dormant, as when a hero leaves it. At that moment:

- a monster holding or engulfing them lets go; a steed and leashed pets go with them;
- timers on their inventory and `svm.moves`-based times in their state are stored as time
  remaining, as `savegamestate()` does for `seer_turn`, and converted back on return.

They come back at the start of a turn, on their old square or the nearest free one. If that level
no longer exists (the last others entered the Planes), they are placed with the others.

If they carry something the others need, such as the Amulet, the others have to wait. Accepted.

## 10. Death and leaving

`done()` normally doesn't return. Life saving, explore mode and "Die? n" make it return in normal
play, so its callers cope with that, but they then act as if the hero had survived: `drown()` and
`lava_effects()` teleport them to safety, `level_tele()` puts them back in the dungeon, and some
call `done()` again. The plan uses that path and makes those follow-ups harmless:

1. In `done()`, after life saving fails and if other heroes are alive:
   - if the hero is already leaving, return at once;
   - record the death: `how`, killer, square, level, HP, and "while ..." reason;
   - do the parts of `really_done()` that don't change the game: score, `topten()` entry and
     dumplog. The state is exact now and won't be later: `level_tele()`, for one, changes `u.uz`
     just for this call;
   - mark the hero `is_leaving`, set `u.uinvulnerable`, HP 1 and `gm.multi` -1, and return. Don't
     call `savelife()`: it prints messages and changes the hero.
2. While `is_leaving` is set, `pline()` prints nothing to that hero, every prompt returns escape, and
   `teleds()`, `safe_teleds()`, `schedule_goto()` and `deferred_goto()` do nothing and report
   success. Monsters no longer choose them.
3. At the next safe point (after the current action, or after the current monster's move),
   `hero_leave(i)` changes the game: whoever holds them lets go, corpse or statue, grave, inventory
   dropped with `drop_upon_death()` on the recorded square, shop bill settled, pets released, and
   the hero is removed from the loop.
4. The last hero uses today's `really_done()` unchanged.

`really_done()` is split so both paths share the code. `topten()`, `outrip()` and
`dump_everything()` must work without closing the windows and more than once per process.

Check all of the roughly 50 calls to `done()`. The ones that cannot continue after a return are
those for `ESCAPED` (`src/do.c:1538`, `src/dungeon.c:1566`, `src/pray.c`), `ASCENDED`, and the second
genocide death after life saving; each needs an explicit `return`. `PANICKED`, `TRICKED` and the
turn limit (`src/allmain.c:272`) still end the whole game.

`#quit` applies to one hero. A dead hero's player may keep watching: they see the last view their
hero had, not the live game.

The end-of-game screens go to that player only, and the others continue without waiting for them.
They are the dumplog, which already contains the tombstone, inventory, attributes, conduct and
overview, and is written through the core's dump functions instead of an interface. The engine
writes it to a file in the game's directory, and the host sends it as text in `ended`, which any kind
of client can show. The last hero gets it too, after today's questions.

## 11. Things that exist once per game

- **Shops.** Every hero has an account with every shopkeeper: bill, credit, debit, loan, visit
  count, and whether the shopkeeper follows them. The active hero's is in `struct eshk`, where all of
  the code expects it. The others are on `mextra->accounts`, saved with the shopkeeper, and `ESHK()`
  exchanges them when another hero is active. `gb.billobjs` stays one list per level; an object on it
  belongs to whoever has it on their bill.
  - If one hero takes, changes or destroys something that another has on their bill, it stays there
    as used up (`is_charged_to_other()`).
  - What has been stolen, and the anger about it, is the same for all: an angry shopkeeper charges
    everybody more and attacks whoever is near. Anybody can pay, which ends it for all.
  - A shopkeeper cares first about a hero they follow, then about one who has something to pay, and
    otherwise about the nearest (`shop_customer()`). They don't follow a thief to another level while
    others on the level owe them something.
  - Leaving a shop without paying is theft even while the shopkeeper is out after somebody else. If
    the shopkeeper is gone from the level, everybody can keep what they have.
- **Quest: one per role.** `init_dungeons()` (`src/dungeon.c`) adds a quest dungeon and a portal
  branch for each different role in the game.
  - `struct role_quest`, one per quest, in `svd.dungeon_topology`: role, dungeon number, home, locate and goal levels, and the
    shared half of `struct q_score` (`killed_leader`, `leader_is_dead`, `leader_m_id`,
    `killed_nemesis`, genders). The personal half (met the leader, was rejected, got
    the quest, and so on) moves to the hero.
  - `In_quest()` means any quest. `quest_dnum`, `qstart_level`, `qlocate_level` and
    `nemesis_level` mean the quest the active hero is in, or else their own. About 35 places use
    them.
  - Quest levels, monsters and texts use the role of the quest, not `gu.urole` of whoever arrives
    first (`src/dungeon.c:1175`, `src/mklev.c:1283`, `qt_montype()`).
  - Heroes of one role share the leader, nemesis and artifact, which are unique in the game. The
    leader judges each hero separately. Once the nemesis is dead, the leader accepts the artifact
    from any of them.
  - In another role's quest, `ok_to_quest()` is false, so they can't go below the home level.
  - The leader sends away only the hero who isn't ready. (`expulsion()` can also remove the portal,
    but nothing in the game asks for that today.)
  - The Master of Thieves is the Rogues' leader and the Tourists' nemesis. With both roles in a
    game there are two of him, and `quest_level_setup()` makes his type the nemesis on the levels of
    the Tourists' quest and the leader elsewhere, whenever another level becomes the current one.
  - Names: branches are matched to dungeons by name, so each quest needs its own. The first role's
    stays "The Quest"; the others are "The Samurai Quest" and so on, which fit in `dname`. The seven
    places that look up "The Quest" by name must find the right one.
  - Portals: a level can hold one branch, and today's Quest entry is on one of only two levels, 6 or
    7 below the Oracle. Leave that as it is for the first role, so that games with one role don't
    change, and give the extra quests a range of six levels from the same place. All six lie above
    Medusa even in the shortest dungeon, and hold no other branch. `parent_dlevel()` already looks for
    a level without a branch, but if there is none it takes a used one without saying so, and
    `place_branch()` then makes only one of the two. Check after `init_dungeons()` that all quest
    entries are on different levels, and panic if not.
  - Fort Ludios becomes less likely to be reachable. Its portal needs a vault on a level deeper than
    10, above Medusa and without a branch. With six quests there can be as few as four such levels
    instead of nine. Accepted.
  - Limits: six different roles use 14 dungeons, of the 15 that `init_dungeons()` accepts, and at most
    114 levels, of the 127 that `savelev()`'s `xint8` can number.
  - **Raising `MAXHEROES` later.** Heroes who share a role use none of this, so only the number of
    different roles counts. Seven fit if the extra quests start one level higher with a range of
    seven. Above 7, either refuse games with more than seven roles, or widen the level number in
    `save.c`, `restore.c`, `files.c` and `util/recover.c`, raise `MAXDUNGEON`, and spread the portals
    further. Add a compile-time check that stops the build if `MAXHEROES` is above 6, with a comment
    that points to these rules.
- **Genocide.** After any genocide, `heroes_genocided()` visits every other hero: monsters of that
  kind die on their level, eggs in their pack too, and they themselves if they were one.
- **Amulet, Wizard, demigod events.** Fields in `u`, so already per hero. `intervene()` and
  `resurrect()` act on the active hero. Only one Amulet exists, so only one hero can ascend with
  it.
- **Vault guard, priests, Oracle, Croesus.** Per active hero; no structural change. `invault()`
  allows one guard at a time per level.
- **Conflict**, **Elbereth**, **scare monster**: evaluated for the hero the monster targets.
- **Difficulty** for random monsters: the first hero on that level.
- **Deaths and history.** `mvitals[].died` and `gg.gamelog` stay game-wide, for extinction and the
  log files. Each log entry has a hero number, and every hero a count of the monsters that died while
  concerned with them; `#chronicle` and `#vanquished` show only one's own.
- **Time.** `urealtime` stays one per game.

## 12. Saving and restarting

### 12.1 What the engine writes

- One function, `server_save()` in `src/save.c`, writes a complete save from memory while the game
  goes on, for every occasion in 12.2. It frees nothing.
- `savegamestate()` writes the hero count and the active hero's number, then the active hero as now.
  Each other hero follows, by the same calls after `hero_switch()`, with what exists only with
  several heroes (`struct hero_extra`) and their map memories. Restoring does the reverse. Pointers
  into levels are written as ids, and `heroes_restored()` finds the things again when all levels
  are there.
- **Nothing about the interface is saved.** Each hero's message history is asked from their own
  interface (`getmsghistory()`), as plain text that any other kind can take back.
- The level files of occupied levels are written from the levels in memory.
- The save format has changed, also for games with one hero: `EDITLEVEL` is 3, and older saves and
  bones aren't accepted. The code that `sfctool` shares with the game reads and writes the new
  format, several heroes included, and compiles; it has not been run, because `sfctool` can't be
  linked without Universal Ctags. If this branch is later merged with `bruce`, `src/bonecheck.c`
  needs the same change.
- **Snapshots.** The engine writes the save to `save/game.new` between two rounds, every 100 turns
  and 10 turns after somebody has changed levels or was set aside, and renames it to `save/game`
  when it is complete and on the disk. So there is always one complete save, and a crash or power
  cut takes the game back to it. The message `saved` tells the host. An earlier version of this plan
  used the `INSURANCE` files, which would have needed the logic of `recover` and a second format.

### 12.2 When a game is saved

A player who closes the page has left; that doesn't save or stop anything for the others (8.6).
The game is saved and stopped when:

- nobody is connected and the grace period is over; or
- the last hero on the map dies or leaves while the others are set aside. Without this the turn loop
  would have no level to run; or
- all connected players agree. The `S` command becomes a proposal: the others see "Alice wants to
  save and stop" and vote; or
- the server shuts down.

The host keeps a small `game.json` for each game from its creation: name, id, state, settings, engine
build, turn, and for each place the kind of client, options, and the hero's name, role,
race, gender, alignment, level, and whether they are alive. The lobby can show a game that isn't
running without starting it.

`dorecover()` doesn't delete the save in server mode. The next one replaces it, and the end of the
game deletes it. After a crash the host starts the engine again by itself, but only if that engine
had made a new save: otherwise the same crash could repeat for ever, and the players have to
restart the game.

### 12.3 Restarting

A game is in one of four states: *running*, *saved*, *gathering* or *ended*.

A new game starts as *gathering* too (8.4), so that every player's kind of client is known before the
engine starts. A hero whose player is missing gets the kind they used last. For a saved game:

1. The first player to rejoin a saved game moves it to *gathering*. No engine runs.
   Everyone who connects sees who is there and who is missing.
2. When the players of all living heroes are present, the game starts.
3. If some are missing, those present can vote to start without them. The vote must be unanimous
   among those present, and they must be more than half of the living heroes.
4. If everybody leaves again, it goes back to *saved*. Nothing in the game has changed.

A game that is stopped before the first turn, or in the tutorial, can't be saved. It goes back to
*gathering* with the heroes that were chosen, and starts again from the beginning when everybody is
there.

A game without its missing players starts with their heroes **set aside** (9.1). They lose
nothing by being away, and they join at the start of a turn whenever they return, without a vote.

Two consequences:

- With two players, both are needed: one is not more than half. So that a vanished friend doesn't end
  the game for good, any player may start alone once it has been saved for 7 days. The
  creator can choose *everyone*, *more than half* (default) or *anyone* for each game.
- Saving doesn't get a hero out of a fight if their player comes back for the restart: same square,
  same monsters. A player who stays away for the restart can dodge one, because the monsters move
  on meanwhile. Accepted, since the others had to vote for it.

There is one save per game, and only the server has it, so nobody can go back to an earlier point.

### 12.4 Engine versions

A save can be read only by a build with the same structures. The host stores each engine build
under its id and restarts a game with the build that saved it. A build is deleted when no saved
game needs it.

The copies are in `.engines/<id>` in the directory for the games (`server/builds.mjs`).

Left for the first other kind of client: with each build the host then also records which kinds of
interface it has. A kind of client that depends on the build, for example because of tile numbers,
gets its files from that build too.

## 13. Tests

The core has no unit-test suite. Build test 1 before anything else. All are in `multihero/test/`,
run by `node --test`; the headless terminal gives tests the screen as text.

1. **One-hero regression.** A test-only build flag, `-DNH_TESTSEED`, makes `sys_random_seed()` and
   `getnow()` return fixed values and writes a trace line per turn: `svm.moves`, count of RNG
   calls, position, HP, level. It must also fix Lua's own seed (`luai_makeseed()` in
   `nhlua/lua/src/lauxlib.c`), which comes from the clock and a memory address and decides the order
   of `pairs()`. Run the built-in fuzzer (`iflags.debug_fuzzer`) for 50,000 turns with 10 seeds on
   the starting commit and on each stage. First run the starting commit twice, to prove that the
   trace is repeatable at all. The traces must be identical. The fuzzer is driven by the game RNG,
   so any stray `rn2()` shows at once.
2. **Swap test.** With `-DNH_TESTSEED`, an environment variable makes the loop park and restore the
   single hero every turn; from stage 7 on also the level. The trace must
   still be identical.
3. **Fuzzing with 2 and 6 heroes**, with `sanity_check` on and `USE_ASAN=1 USE_UBSAN=1`: no panic,
   `impossible()` or sanitizer report in 50,000 turns. Extend `sanity_check()`: every hero has at
   most one proxy, positions agree, parked inventories are consistent.
4. **Scripted scenes** in wizard mode, with one scripted client per hero checking its own screen, on
   the native server: each row of the tables in 5.2 and 5.3; death by melee, by ray, by drowning,
   by lava, by leaving through level teleport, and by one's own rebound; a hero's screen showing
   what another hero and the monsters do; both heroes in one shop; one leaving while the other
   fights; saving and restoring with heroes on two levels; two roles and two heroes of one role in
   their quests.
5. **Secrecy.** In every scene, record what each client receives. Bob's messages must not contain
   anything about Alice's level, pack or prompts that Bob can't see. A later interface that sends
   structured messages also needs a check that unidentified objects can't be told apart (8.7).
6. **Server**: reconnecting in the middle of a prompt gives the same screen; oversized or
   malformed messages do no harm; time limit and grace period, also with a hostile monster next to
   the hero; setting aside and coming back; the last present hero dying while the others are set
   aside; every path through 12.3; recovery after `kill -9` of the engine (from the last snapshot)
   and of the host (from the save the engine then makes); names that don't exist. Creating a game:
   too many places, an impossible combination, a name already taken, starting early with a
   place empty and with a player away, and joining after that.
7. **Browser**: one Playwright test with two pages: one creates a game, both choose their heroes and
   play it.
8. **Different interfaces in one game.** A test-only interface, a copy of `hup_procs` that records
   its calls (`testseed_recorder()` in `herosrv.c`), is given to one hero, who is played automatically, while the other uses `win/tty`.
   Nothing meant for one may reach the other, and a game saved this way must restore with the two
   kinds exchanged. This keeps 7.1 and
   7.2 honest while the terminal is the only real interface. Also with two terminals: different
   symbol sets, `color` on and off, and one hero on the Rogue level.
9. **Largest game.** Start 1,000 games with six heroes of six different roles, each with another seed.
   Every hero must be placed, and connected to the stairs unless the level had no such square left;
   every quest entry must be on a level of its own above Medusa; the dungeon and level numbers must be
   within the limits of section 11. In a few of them, take each hero through their own portal and
   back, save, and restore.

Also, for every stage: `make all` without new warnings and `make check-lua-syntax`.

## 14. Stages

Each stage builds, passes tests 1 and 2 where they apply, and is one or more commits on the
checked-out branch. Leave `nhweb/` (build output left from the `bruce` branch), `playground/` and
`util/bonecheck-run` out of all commits.

1. **Test harness** (13.1), with reference traces from the starting commit.
2. **Hero state**: `hero.c`, `hero.h`, `hero_switch()`, the classification table, swap test. The
   glyph map is reached through a pointer; the other heroes get their own in stage 5, when they are
   created.
3. **Turn loop** split (6.1), still one hero, with the flags of regions per hero. The loop over
   several heroes (6.2) comes with them in stage 5, and 6.3 and 6.4 in stage 7.
4. **Server and client, one hero**: the interface as part of the hero (7.1), `hero_wait()`, per-hero terminals in `win/tty`,
   `herosrv.c`, host, client, `--dumproles`, and creating a game (8.4) with one place. One person
   plays in the browser and can reconnect. This tests the client-server part without the
   complication of several heroes.
5. **Several heroes on one level**: starting a game (4.4), several places in 8.4, proxies,
   `heroes_refresh()`, `choose_hero()`, pet ownership, two browsers, test 3, the part of test 8 with
   two terminals, and the placing part of test 9. Hero-on-hero attacks and level changes refused, and
   no saving. Until stage 8, a game can't start while a player who has chosen a hero is away.
   Until stage 6, `is_hero_spared()` keeps anything from happening to a proxy, in the functions that
   5.3 redirects; it stays in `tamedog()`. Still to be written: the recording interface of test 8 (stage 8, which needs it for
   saved games), and the check in test 9 that the places are connected to the stairs (stage 9).
6. **Death and combat**: sections 10, 5.2 and 5.3, and the scenes of test 4 for them
   (`multihero/test/scenes.test.mjs`). A hero who dies while no other is left alive, even if both
   die in the same moment, ends the game in `really_done()`. Death by drowning and lava is left to
   the fuzzer (`NH_TESTDEATHS`), and the scenes with shops come with stage 9.
7. **Different levels**: section 9, 6.3 and 6.4, with the Rogue level part of test 8. The scenes are in
   `multihero/test/levels.test.mjs`; `NH_TESTLEVELS` makes the heroes of the fuzzer travel.
8. **Saving and restarting**: section 12, 9.1 and 8.6, with the saving part of test 8. The engine's part
   is tested in `multihero/test/saving.test.mjs`: the fuzzer plays games in several runs of the engine,
   and each save is compared with the one made right after restoring it (`NH_TESTSAVE`,
   `NH_TESTSAVELOG`, `NH_TESTAWAY`). The host's part is in `several.test.mjs`.
9. **Shared things**: section 11, including a quest per role, with the rest of test 9.
10. **Documentation**: `multihero/README.md`, `doc/Guidebook.mn` and `.tex`, `doc/nethack.6`,
    `doc/fixes5-0-1.txt` (New Features).

New C files go into `sys/unix/Makefile.src`, `Files` and the other ports' build files; then rerun
`setup.sh`.

Stage 4 is the first thing to see in a browser, and stage 5 the first with two players. The order
matters: `hero_switch()` from stage 2 also switches the interfaces of stage 4.

## 15. Risks and deferred work

- **Missed state** (4.1) is the main risk: hundreds of globals, and a miss gives odd behaviour, not
  a crash. Here it can also show one player another's secrets. Tests 2, 3 and 5 are the defence.
- **Switching in the middle of an action.** Redirects switch heroes deep inside zaps and
  explosions. Callers that cached `u.ux` or `gi.invent` go wrong. Always use `hero_visit()`/`hero_visit_end()`,
  and check callers when adding a redirect.
- **Carrying on after death** (section 10). About 50 places run on after a hero has died. The checks
  on `is_leaving` cover the ones found by reading; the fuzzer with several heroes has to find the
  rest.
- **Upstream merges.** The hooks are small, but the `moveloop_core()` split and the tty state changes
  will conflict.
- **Look.** The game looks like terminal NetHack: no tiles or clickable menus. A graphical client is
  a project of its own (8.7), but shouldn't need changes to the rest.
- **Pace.** With six heroes, each player waits for five others. Typing ahead and the time limit help a
  little; nothing else in this design does. This decides whether `MAXHEROES` can grow. A possible
  remedy for later: all players choose their next command at the same time, and the engine carries
  them out in order.
- **Balance.** Six heroes share one dungeon's food, items and experience. Not adjusted at first.
- **Shared knowledge.** Traps and object details one hero has learned are visible to the others
  (section 2), which matters more now that players have separate screens.
- **Deferred:** authentication and hardening for the open internet, notifying players that a game
  is gathering, joining a running game as a new hero, live spectators, a graphical client, trading,
  stealing and grabbing between heroes, bones.
