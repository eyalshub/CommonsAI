# Commons in a container. Node runs the TypeScript directly: there is no build step.
FROM node:22-slim

ENV NODE_ENV=production \
    HOME=/data \
    COMMONS_BIND=0.0.0.0

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY ui ./ui
COPY spaces-library ./spaces-library
COPY commons.example.yaml ./

# One volume holds everything that is yours: commons.yaml, .env, the database and the backups.
RUN mkdir -p /data && chown node:node /data
VOLUME /data
WORKDIR /data
USER node

EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.COMMONS_PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

ENTRYPOINT ["node", "/app/src/cli.ts"]
CMD ["serve"]
