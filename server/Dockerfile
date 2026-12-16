# Stage 1: Install all dependencies
FROM node:26-alpine AS deps

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# Stage 2: Compile TypeScript -> dist/
FROM deps AS builder

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Stage 3: Test runner image (--profile test)
FROM builder AS test

COPY vitest.config.ts ./
COPY tests ./tests
CMD ["npx", "vitest", "run"]

# Stage 4: Lean production runtime (api-1, api-2, worker, migrate, s3-init)
FROM node:26-alpine AS production

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist

USER node
EXPOSE 3000 3001

CMD ["node", "dist/api/index.js"]
