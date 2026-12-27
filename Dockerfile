# syntax=docker/dockerfile:1
FROM node:22.23.5-alpine3.24 AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY . .
RUN npx prisma generate \
  && npm run build \
  && npm prune --omit=dev \
  && test -x node_modules/.bin/prisma

FROM node:22.23.5-alpine3.24 AS runtime
ENV NODE_ENV=production
WORKDIR /app
# Files stay owned by root, so the app user cannot modify its own code.
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma.config.ts ./
COPY --from=build /app/prisma/schema.prisma ./prisma/schema.prisma
COPY --from=build /app/prisma/migrations ./prisma/migrations
USER node
EXPOSE 4000
CMD ["node", "dist/main.js"]
