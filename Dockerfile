FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
RUN npx tsc -p tsconfig.json

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./
COPY console ./console
COPY skills ./skills
RUN useradd -m -u 10001 blud && mkdir -p /app/data /app/workspace && chown -R blud /app
USER blud
EXPOSE 8080
CMD ["node", "packages/runtime/dist/src/main.js"]
