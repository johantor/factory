# Node 26 and psql on the factory's base image. This is version 15 of the client, and `pg_dump` refuses a
# server that is newer than itself: when you need it, install the client from PostgreSQL's own repository.
FROM factory-base
USER root

RUN apt-get update \
  && apt-get install -y --no-install-recommends libatomic1 postgresql-client \
  && rm -rf /var/lib/apt/lists/*
COPY --from=node:26-bookworm-slim /usr/local /opt/node

# In front of the base image's own Node.
ENV PATH=/opt/node/bin:$PATH
USER agent
