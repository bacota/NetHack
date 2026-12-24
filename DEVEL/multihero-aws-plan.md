# Plan: the game for several heroes on AWS

Status: written and tested as far as that is possible without Docker and without an AWS account. The image
has never been built by Docker, and nothing has been deployed: section 13, stage 7, says what must be
measured then. `terraform/README.md` says how to deploy. This continues `multihero-plan.md`, whose sections 8.4
(creating a game) and 8.5 (identity) it replaces.

## 1. Goal

1. A landing page offers three choices: **create** a game, **join** a new one, **rejoin** an existing
   one. Every choice needs the name of the game; creating also the number of players; rejoining also
   the name of the hero.
2. The game runs in one Fargate container that is started when somebody needs it and stops when
   nobody plays. Saved games are kept in S3.
3. Two environments, development and production, in one AWS account, from the same Terraform code.
   They differ only in the values of Terraform variables.
4. There are never two NetHack processes for one game, also with several containers later.

The C code doesn't change.

## 2. Decisions (change these before implementing if wrong)

- **Security through obscurity, for now.** Anybody who finds the page can create games, and whoever
  knows the names of a game and a hero can play that hero. Section 11 says what limits the damage.
  The creation password and the secret links go away.
- **DynamoDB holds the state of the games, S3 only the saved games.** The Lambda can't validate
  against S3 alone: it can't read the heroes' names in a saved game, which is binary, and a game that
  is running but hasn't been saved yet must be found too.
- **NetHack starts when the game is full.** The engine needs all heroes at its start, so Node.js
  keeps the waiting room, as it does now. The same goes for a saved game: it goes on when enough of
  its players are back.
- **CloudFront is the only public address**, also for the WebSocket. It ends TLS with a certificate
  whose ARN is a variable. The container needs no certificate.
- **A game stops after 15 minutes without a move**, with a warning 5 minutes before. The same goes
  for a waiting room in which nothing happens.
- **The name of a game is free again** when the game has ended, or when it has no saved game and nobody
  has used it for a week. While there is a saved game, its name stays taken, however old it is.
- **The container stops 5 minutes after the last game has stopped**, not at once, so that friends can
  start another game without waiting for a new container. The time is a variable; 0 means at once.
- **x86-64, not ARM.** ARM would save about 12 cents a month, but the image would have to be built
  under emulation on an x86 computer, and couldn't be tested there at full speed. This can't be
  changed later without losing the saved games, which only their own build can read.
- **Budget alerts** are left out, because the account has a budget.

## 3. Overview

```
             https://play.example.com
browser ──────────► CloudFront ──┬─ /        ► S3 bucket: page, scripts, xterm.js
                                 ├─ /api/*   ► API Gateway ► Lambda ─┬► DynamoDB
                                 │                                   └► ECS: start the container
                                 └─ /play    ► Fargate container ────┬► DynamoDB
                                   WebSocket    Node.js              └► S3 bucket: saved games, engines
                                                 ├─ nethack (game 1)
                                                 └─ nethack (game 2)
```

A player opens the page, fills in the form, and the Lambda says yes, no, or "yes, but the server is
still starting". In the last case the page asks again every 2 seconds. Then it opens the WebSocket.
The Lambda decides early, so that nobody waits a minute for a refusal; Node.js decides for good.

## 4. What the player sees

### 4.1 The landing page

One form with a choice of three:

| Choice | Fields |
|---|---|
| Create a game | game, players (1 to `MAXHEROES`); under "More settings": who must be back to go on with a saved game, and seconds for an action, as now |
| Join a new game | game |
| Rejoin a game | game, hero |

- **Names of games** have 1 to 30 characters: letters, digits, spaces, `-` and `_`. Upper and lower
  case count as the same, and several spaces as one.
- **Names of heroes** follow the rule that exists: 1 to 31 letters and digits, different within a
  game, without regard to case.
- The hero is chosen in the waiting room, as now. It shows the name of the game, the number of free
  places and a link to copy for friends, `/#join/Friday%20night`, which fills in the form.
- Once a hero is chosen, the address becomes `/#rejoin/Friday%20night/Bob`. **Reloading the page** goes
  straight back to the game. Opening that address in any other way only fills in the form: a browser
  that restores old tabs must not start the server.

### 4.2 Refusals

| Request | Refused when | Text |
|---|---|---|
| create | the name is in use | There is already a game called … |
| join | no such game, or it has ended | There is no game called … |
| join | every place has a hero | That game is full. |
| join | it has started | That game has started. If one of its heroes is yours, choose "Rejoin". |
| rejoin | no such game, or it has ended | as above |
| rejoin | no hero of that name | That game has no hero called … |
| rejoin | the hero has died or left | … is no longer in that game. |

A dead hero's player who is still connected sees how the adventure went, as now.

### 4.3 No moves

A move is a key from any player of the game; in a waiting room, an arrival, a choice, a vote or a chat
message. Pings aren't moves (section 8.6 of the other plan).

- **After 10 minutes** every player sees: "Nobody has made a move for 10 minutes. The game will be
  saved and stopped at 14:35." with a button **Keep playing**, which counts as a move, for players who
  are waiting for somebody else's turn. The title of the page changes too, for tabs in the
  background.
- **After 15 minutes** the game is saved and stopped. The page says: "The game was saved because nobody
  made a move for 15 minutes. To go on, choose Rejoin, with the game *Friday night* and the hero *Bob*."
  and has a button that does so. **It doesn't reconnect by itself**, or a forgotten tab would keep the
  server running for ever.
- A game before its first turn, or in the tutorial, can't be saved. The text then says that it starts
  again with the same heroes.

### 4.4 Lost connections

When the connection is lost for any other reason, such as a new version being deployed, the page asks
the Lambda again (*rejoin*, or *join* before a hero is chosen), because the server may have to be started
or may have moved. It tries for 5 minutes and then shows a button.

## 5. State

### 5.1 The table

One DynamoDB table per environment, on-demand, with one key, `pk`.

**A game**, `pk = game#<name in lower case>`:

| Attribute | Content |
|---|---|
| `id` | random, new for every game; names the game's objects in S3, so that a new game with an old name can't touch the old one's |
| `name` | as typed |
| `state` | `gathering`, `running`, `saved` or `ended`, as in `game.json` now |
| `places` | for each place: the hero or null, and their fate |
| `settings`, `created` | as now |
| `saved` | key of the object in S3, turn, time, fates at that moment, id of the engine build; or null |
| `owner` | id of the container that runs the game, and its slot; or absent |
| `usedAt` | written when a player connects and at every save |
| `requestId` | of the request that created it, so that a repeated one isn't refused |
| `expiresAt` | 30 days after the end, for DynamoDB to delete it |

**A container**, `pk = server#<slot>`; there is only slot 1 now:

| Attribute | Content |
|---|---|
| `id` | random, new for every container |
| `state` | `starting`, `ready`, `stopping` or `stopped` |
| `leaseUntil` | the container is taken for dead after this |
| `requestedAt` | when the Lambda last asked for a container |

### 5.2 Never two NetHack processes for one game

All these are conditional writes, which DynamoDB carries out one after the other:

1. **One container per slot.** A container takes the slot when its state is `starting` or `stopped`, or
   the lease has run out. A second one, for example during a deployment, waits until then.
2. **The lease.** The container renews it every 15 seconds, for 60 seconds. If it hasn't managed to
   for 40 seconds, it kills its engines and exits, before anybody else may take its games. The clocks
   of AWS machines differ by far less than the 20 seconds between.
3. **One owner per game.** Node.js writes itself as owner before it loads a game. The condition: no
   owner, or an owner that no longer holds its slot. Both records are checked in one transaction.
   If this fails, the player is told to ask the Lambda again.
4. **Every later write** to the game's record has the condition that `id` and `owner` are still the
   same. If it fails, the engine is killed without saving.
5. **A save is uploaded under a new name**, and then the record is made to point to it. A container
   that has lost the game can upload, but nobody will ever read that object.
6. **Within the container**, a map from the name to the promise of the game makes sure that two players
   who come at the same moment get the same one.

When a game has stopped and nobody is in it, Node.js gives it up: it removes the owner, forgets the
game and deletes its local directory.

With several containers later, the Lambda reads the owner of the game and sends the player to that
slot. Nothing in the table has to change.

### 5.3 S3

| Key | Content |
|---|---|
| `<name>/<id>/<turn>-<random>` | a saved game; 70 KB at the start (measured), more with every level visited |
| `.engines/<build id>/<file>` | an engine build, about 6 MB once stripped; `complete` is its last object |

- **The game's name**, in lower case, comes first, so that a person finds the saves of a game without its
  record. The id after it tells the game from earlier ones with the same name. No game's name has a dot,
  so none can be in the way of `.engines`.
- **Upload** after every save that the engine reports (every 100 turns, soon after a change of level,
  and when it stops), one at a time per game; if several are waiting, only the last. Failures are
  repeated with growing pauses, and the players are told if there has been no upload for 5 minutes.
- The previous save is deleted once the record points to the new one. The bucket keeps deleted
  versions for 30 days, so mistakes can be repaired by hand.
- **Engine builds** are stored when a container with a new one starts, and are never deleted; 100 of
  them cost about a cent a month.

## 6. Changes to the present program

```
multihero/
  shared/            used by the server and the Lambda
    names.mjs          names of games and heroes: valid? the key?
    requests.mjs       decides on create, join and rejoin from a game's record: section 4.2
    registry.mjs       the records of section 5.1, in DynamoDB
  server/
    store-local.mjs    records, saved games and engine builds, with files (game.json, as now)
    store-aws.mjs      the same functions, with registry.mjs and S3
    slot.mjs           the lease of section 5.2
    container.mjs      the main program on AWS: section 8
    cloud.mjs          DNS record and ECS service
    idle.mjs           section 4.3, and when the container stops
    host.mjs, game.mjs, identity.mjs, builds.mjs    changed
  lambda/index.mjs
  client/            landing page, waiting for the server, warnings
  container/         Dockerfile, supervisor.sh
```

- **The server still runs without AWS**, with `npm start`: then the records are files, and Node.js serves
  the page and answers `/api/play` itself with the same `requests.mjs`. All present tests keep running
  this way.
- **`identity.mjs`** now maps `{ game, hero }` to a place. It stays the only thing to replace when
  players have accounts.
- **Protocol.** `create` goes away: the Lambda has written the record already, and the creator joins like
  everybody else. `join` has `game`, and `hero` when rejoining. New from the server: `idle` (when the
  game will stop). New from the client: `stay` (the button). A connection closed with the reason `idle`
  must not be made again by the page; one closed with `server stopped` must.
- **Places.** A player without a hero holds a place only while connected. The first place still belongs
  to whoever comes first, normally the creator, who can start without the others.
- **Limits.** At most 40 running games in a container; more are refused with a text. Each engine is
  started through `prlimit` with 256 MB of address space; it needs 10 MB (measured).

## 7. The Lambda

`POST /api/play` with `{ action, game, hero?, players?, settings?, requestId? }`; the answer is
`{ server: "ready" | "starting" }`, or 4xx with `{ error }`.

1. Check the form of the request (`names.mjs`).
2. Read the game's record, consistently, and decide (`requests.mjs`). **Create** writes the record,
   on condition that there is none, or that it has ended, or that it has no `saved` and `usedAt` is over
   a week ago. Of two players who want the same name at once, one is refused.
3. Read the container's record:
   - `ready` with a valid lease: answer `ready`.
   - `stopping`, or `starting` for less than 2 minutes: answer `starting`.
   - otherwise write `starting`, on condition that nobody else has just done so, set the desired count
     of the ECS service to 1, and answer `starting`.

The page repeats the request until it is `ready`; after creating it repeats `join`. It is written
for Node.js, with only the AWS SDK that Lambda has already.

## 8. The container

**Image.** Stages on the same base, pinned by digest: one builds the engine with
`test/build-engine.sh -p` and strips it, the last has Node.js, the engine and `multihero/server`. The
build id is a hash of the engine, so unchanged C code must give the same bytes: built with
`REPRODUCIBLE_BUILD`, with the time of the last commit that touched it as `SOURCE_DATE_EPOCH`, and
without the linker's build id. Two builds in an unpacked base image gave the same bytes. A newer compiler
from Debian gives another build; that only costs its space in S3.

**Processes.** `initProcessEnabled` provides an init process that collects orphans. Below it,
`supervisor.sh` runs Node.js and passes signals on. If Node.js dies, the engines notice and save their
games; the supervisor starts Node.js again with the same container id, so that it still owns the
games, waits for the engines and uploads what they have saved. Otherwise the death of Node.js would end the whole
container at once.

**Start**
1. Take the slot (5.2).
2. Store the engine build in S3 if it isn't there.
3. Find the task's public address and write it to the DNS record `origin.<domain name>`, with a TTL of 10
   seconds. Wait until Route 53 reports the change as done.
4. Write `ready`.

If nobody comes, it stops like any idle container. If the start fails, it sets the desired count to 0, or
ECS would try again for ever; the next player's request starts it once more.

**Stop when idle:** no engine runs and no waiting room is active for 5 minutes.
1. Write `stopping`, on condition that the state is `ready`. New connections are refused from here on,
   and the page asks the Lambda again.
2. Set the desired count of the service to 0.
3. Write `stopped`, as the very last thing: only then may the Lambda set the count to 1 again.

**Stop by SIGTERM** (a deployment, or AWS replacing the machine): the same without step 2, and all games
are saved and uploaded in between. ECS allows 120 seconds (`stopTimeout`); saving 120 games took one
second in the load test, without the uploads.

**Health.** ECS calls `/health` in the container and replaces it if Node.js hangs.

**CloudFront and the changing address.** I found no documented rule for how long CloudFront remembers
an origin's address. Therefore: a short TTL, a connection timeout of 3 seconds with a single
attempt, and a page that tries again. The first deployment to development measures this (stage 7).

## 9. Terraform

```
terraform/
  deploy.sh
  shared/              the repository for images; one for both environments
  app/                 everything else
  environments/        dev.tfvars, prod.tfvars: ignored by git (terraform/.gitignore)
```

`terraform/.gitignore` has `environments/*.tfvars`, `.terraform/`, `*.tfstate*` and `*.tfplan`. The
lock files of the providers are committed.

**Variables**

| Variable | dev | prod |
|---|---|---|
| `environment` | `dev` | `prod` |
| `aws_region` | `us-east-1` | `us-east-1` |
| `domain_name` | `dev.example.com` | `play.example.com` |
| `route53_zone_id` | to fill in | to fill in |
| `certificate_arn` | to fill in | to fill in |
| `is_caching_enabled` | `false` | `true` |
| `task_cpu`, `task_memory` | 256, 512 | 256, 512 |
| `max_running_games` | 40 | 40 |
| `idle_minutes`, `idle_warning_minutes` | 15, 5 | 15, 5 |
| `container_linger_minutes` | 5 | 5 |
| `log_retention_days` | 7 | 30 |
| `can_destroy_data` | `true` | `false` |

- **The certificate** must be in `us-east-1`, whatever the region, because CloudFront takes no other, and
  it must cover `domain_name`. The variable's validation checks the region. `origin.<domain name>`
  needs none.
- `can_destroy_data` sets `force_destroy` of the buckets and, reversed, the deletion protection of the
  table. In production `terraform destroy` therefore stops at the saved games.
- `image_tag` is set by the script.
- The buckets are `nethack-<environment>-saves-<account id>` and `nethack-<environment>-page-<account id>`:
  names of buckets are unique among all accounts, and these are known before anything is created.
- In git are `dev.tfvars.example` and `prod.tfvars.example`, to be copied.

**Resources of `app`**

| Part | Resources |
|---|---|
| Page | private S3 bucket, readable only by CloudFront (origin access control); the files as `aws_s3_object` |
| CloudFront | a distribution with three behaviours (below), and the security headers that `host.mjs` sends now |
| DNS | `domain_name`, A and AAAA, alias to CloudFront; `origin.<domain name>` with a placeholder that the container overwrites (`ignore_changes`) |
| API | HTTP API, `POST /api/play`, limited to 10 requests per second; Lambda with its log group |
| Data | table; private S3 bucket for saved games, with versions, of which old ones go after 30 days |
| Network | VPC, internet gateway, two public subnets. No NAT gateway and no load balancer, which would cost more than everything else |
| Container | ECS cluster, task definition, log group; service with desired count 0, which Terraform sets only once (`ignore_changes`), at most 100% and at least 0% during deployments, and no rebalancing between zones |
| Firewall | port 8080 only from CloudFront's managed prefix list. It counts as 55 of the 60 rules a security group may have, so there is room for one port only |

| Behaviour | To | Caching | Forwarded |
|---|---|---|---|
| default | S3 | if `is_caching_enabled`: a day in CloudFront, while browsers always ask (`s-maxage=86400, max-age=0`) | nothing |
| `/api/*` | API Gateway | never | all but `Host` |
| `/play` | `origin.<domain name>:8080`, HTTP | never | everything, which the WebSocket and the check of `Origin` need |

**Permissions**, each limited to the environment's own resources:

- Lambda: read and write the table; `ecs:UpdateService` on the service.
- Container: read and write the table and the bucket for saved games; `ecs:UpdateService` on the
  service; change only the record `origin.<domain name>`; read network interfaces.

**State.** One S3 bucket for Terraform's state, with a key per environment and Terraform's own locking
(`use_lockfile`). A tfvars file can't choose the state, so the script always sets both together;
otherwise the values for production could be applied to development.

## 10. `terraform/deploy.sh`

| Command | What it does |
|---|---|
| `deploy.sh setup` | once per account: the bucket for the state and the repository for images |
| `deploy.sh dev` | builds the image, pushes it, `terraform plan`, asks, applies, empties CloudFront's cache, runs the check below |
| `deploy.sh prod` | the same, but **never builds**: it takes the image that was built from this commit for `dev`, and refuses if there is none or if files have changed since |
| `deploy.sh check ENV` | creates a game, joins, plays a few turns, saves, rejoins; prints how long the start took |

- The tag of the image is the commit. For `dev`, files that haven't been committed are allowed; the tag
  then says so.
- For production the image gets a second tag, `prod-<commit>`. The repository keeps the last 10 of those,
  and of the others the last 20, so that work on development never pushes out what production runs.
- The image is pushed before Terraform changes the service, or a running service would look for an
  image that isn't there yet.
- If games are running, the script says how many and asks. They are saved, the new container starts,
  and the pages reconnect by themselves after a minute or two.
- It checks first that `docker`, `terraform`, `aws` and `npm` are there and usable, that the tfvars file
  exists and is filled in, and it names the AWS account it is about to change.
- `--yes` answers the questions.

It needs the right to use Docker. On this computer `docker` is installed, but the present user may not
reach it (`permission denied` on its socket).

## 11. Security for now

Accepted, until there are accounts: anybody can create games, and names are the only keys. The page
says so next to the form. What limits the damage:

- never more than one container per environment, which costs at most $13 a month if it never stops
- at most 40 running games and 10 requests per second
- size and rate of messages, and checks of names and options, as now
- the engine can't start other programs or write elsewhere, as now

The way from CloudFront to the container isn't encrypted. It carries names, keys and screens. **This must
change before players have passwords or tokens that pass through it**; the container then needs its own
certificate.

**Later, with Cognito:** API Gateway checks the token; `places[i]` gets a `user`; `requests.mjs` compares it
when rejoining; and the Lambda gives the page a short-lived signed ticket that Node.js checks. The table,
the protocol and `game.mjs` are prepared for that by `identity.mjs`.

## 12. Costs

US East, per month, without the hosted zone, which exists already:

| | dev, 10 hours | prod, 40 hours |
|---|---|---|
| Container, 0.25 vCPU and 0.5 GB, $0.0123 an hour | $0.12 | $0.49 |
| Its IPv4 address, $0.005 an hour | $0.05 | $0.20 |
| Lambda, API Gateway, DynamoDB, S3, CloudFront, logs, images | a few cents | a few cents |

Together about $1. Every session costs an additional 20 minutes at most, because of the idle times: half
a cent. DynamoDB: $0.625 per million writes; renewing the lease takes 240 an hour.

## 13. Stages

Each stage ends with its tests passing and a commit. Stages 1 and 2 need no AWS at all. **No stage
creates anything in AWS**: the first `deploy.sh setup` and `deploy.sh dev` are run by the user, or on
their explicit request.

1. **Names instead of links.** `names.mjs`, `requests.mjs`, local registry, protocol, landing page, reloading,
   refusals.
   *Tests:* every row of 4.2; two creators of the same name at once; a place is free again when a
   player without a hero leaves; names that differ in case or spaces; reuse after the end, and after
   a week without a saved game, but never while there is one. The present server and browser tests, changed to names.
2. **No moves.** `idle.mjs`, warning, button, stop, texts.
   *Tests* with short times: the warning reaches everybody; a key and the button each cancel it; pings
   don't; the page doesn't reconnect after an idle stop but does after others; a waiting room stops;
   before the first turn the heroes are kept.
3. **DynamoDB and S3.** `registry.mjs`, `store-aws.mjs`, `slot.mjs`, owner, lease, giving games up.
   *Tests* against DynamoDB Local and a small S3 stand-in written for the tests: the same test file for
   both registries; two servers that want the same game a hundred times over, of which exactly one
   gets it; a server that is stopped with SIGSTOP past its lease and then goes on can't save;
   uploads that fail, are slow, or overtake each other; a game played on one server goes on in
   another with an empty disk; a game of an older engine build.
4. **Container.** Dockerfile, supervisor, start, stop, health, limits.
   *Tests:* Node.js is killed and nothing is lost; SIGTERM with 40 games; a game that uses too much
   memory ends alone; two image builds give the same build id; the order of the steps when stopping,
   with a player who arrives at each point in between.
5. **Lambda**, with the page's waiting for the server.
   *Tests:* every state of the container's record; two requests at once start one container; an ECS
   call that fails is repeated by a later request.
6. **Terraform**: `shared`, `app`, sample tfvars, `.gitignore`.
   *Tests:* `fmt -check`, `validate`, and `terraform test` with mocked providers: both sample files, caching on
   and off, a certificate from the wrong region.
7. **`deploy.sh`** and its check. Then, when the user has deployed to `dev`: measure the start, how long
   CloudFront keeps the old address, and that a WebSocket stays open for 20 quiet minutes with our pings
   (AWS's own pages disagree on when CloudFront closes a quiet one). Adjust the times if needed.
8. **Documentation:** `multihero/README.md`, `terraform/README.md` (first deployment step by step, restoring a
   saved game, moving to a new version, removing an environment), and sections 8.4 and 8.5 of
   `multihero-plan.md`.

In all stages: the whole test suite, including the regression test for games with one hero, passes before
each commit, and passes quietly. Some tests of stage 4 need Docker, and those of stage 3 need DynamoDB
Local (`test/get-dynamodb-local.sh`; Java, no Docker); without them they are reported as skipped, never
as passed.

## 14. Left out

- Accounts, and any proof that a hero is one's own.
- More than one container. Prepared: slots, owners, the Lambda's answer. Missing: an address per slot, and
  choosing a slot for a new game.
- Telling players that a friend is waiting.
- Giving up a saved game that nobody wants any more, which would free its name. Until then its record can
  be deleted by hand; `terraform/README.md` says how.
- How the adventure went, for a player who wasn't connected when their hero died.
- A page that was left open on one device takes the game back from another when it reconnects.
- A scheduled check for a container that fails to stop; the budget would show it.
