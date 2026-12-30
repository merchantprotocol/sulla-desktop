ARG PG_MAJOR=16
ARG PGVECTOR_VERSION=0.8.1
FROM postgres:${PG_MAJOR}-alpine AS pgvector-builder
ARG PGVECTOR_VERSION
# PGXS compiles JIT bitcode with the exact clang the base image's PostgreSQL
# was built with (pg_config LLVM_CONFIG/CLANG). Derive that LLVM major from
# pg_config instead of hard-coding it, so base-image LLVM bumps (21 -> 22 in
# postgres:16-alpine3.25) cannot break the pgvector build again.
RUN set -eux; \
    llvm_major="$(pg_config --configure | sed -n 's/.*LLVM_CONFIG=[^ ]*\/llvm\([0-9][0-9]*\)\/bin\/llvm-config.*/\1/p')"; \
    test -n "$llvm_major"; \
    apk add --no-cache build-base git "clang${llvm_major}" "llvm${llvm_major}-dev"; \
    git clone --branch v${PGVECTOR_VERSION} --depth 1 https://github.com/pgvector/pgvector.git /src/pgvector && \
    make -C /src/pgvector OPTFLAGS="-O3" && make -C /src/pgvector install

FROM postgres:${PG_MAJOR}-alpine
COPY --from=pgvector-builder /usr/local/lib/postgresql/vector.so /usr/local/lib/postgresql/vector.so
COPY --from=pgvector-builder /usr/local/share/postgresql/extension/vector* /usr/local/share/postgresql/extension/
