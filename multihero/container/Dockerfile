# The server for AWS.  terraform/deploy.sh builds it, with the files of the
# working tree as the context:
#
#   git ls-files ... | tar ... | docker build -f multihero/container/Dockerfile -
#
# The id of an engine is a hash of its program, and saved games need the engine
# that wrote them.  So the same C code should give the same bytes: the
# directory is always the same, there is no git here whose commit would get
# into the program, the date comes from outside, and the linker's build id is
# removed, which depends on more than the program.
#
# Both stages have the same base, so the engine finds the libraries it was
# linked with.  node:24-trixie-slim of December 2026:
ARG BASE=node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6

FROM ${BASE} AS engine
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        gcc libc6-dev make bison flex libncurses-dev uuid-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /nethack
# only what the engine is made of, so that it isn't built again when
# something else has changed
COPY dat dat
COPY doc doc
COPY include include
COPY nhlua nhlua
COPY src src
COPY sys sys
COPY util util
COPY win win
COPY multihero/test/build-engine.sh multihero/test/
ARG SOURCE_DATE_EPOCH
RUN SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:?} multihero/test/build-engine.sh -c -p /nethack \
    && mkdir /engine \
    && cd playground \
    && strip --remove-section=.note.gnu.build-id nethack \
    && cp nethack nhdat symbols license sysconf /engine/ \
    && chmod -R a+rX /engine

FROM ${BASE} AS modules
WORKDIR /app
COPY multihero/package.json multihero/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${BASE}
RUN apt-get update \
    && apt-get install -y --no-install-recommends libncursesw6 libuuid1 ncurses-base \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=modules /app ./
COPY multihero/server server
COPY multihero/client/files.json client/
COPY multihero/shared shared
COPY multihero/container/supervisor.sh multihero/container/health.sh container/
COPY --from=engine /engine /engine
# a library that is missing should be noticed here
RUN ! ldd /engine/nethack | grep "not found" \
    && mkdir /games && chown node:node /games
USER node
ENV NODE_ENV=production PORT=8080 ENGINE_DIR=/engine GAMES_DIR=/games
EXPOSE 8080
CMD ["container/supervisor.sh", "node", "server/container.mjs"]
