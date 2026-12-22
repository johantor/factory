# Node 26 and the Postgres client on the factory's base image.
FROM factory-base
USER root

RUN apt-get update \
  && apt-get install -y --no-install-recommends libatomic1 postgresql-client \
  && rm -rf /var/lib/apt/lists/*
COPY --from=node:26-bookworm-slim /usr/local /opt/node

# In front of the base image's own Node.
ENV PATH=/opt/node/bin:$PATH
USER agent
