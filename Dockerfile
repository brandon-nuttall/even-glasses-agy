FROM node:20-slim AS builder

WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

COPY src/ ./src/
RUN npm run build

FROM node:20-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist/ ./dist/
COPY agy-plugin/ ./agy-plugin/
COPY README.md LICENSE ./

USER 1000:1000
ENTRYPOINT ["node", "/app/dist/cli.js"]
CMD ["start", "--no-qr"]
