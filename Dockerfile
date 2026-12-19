# Cloud Run 用のイメージ（next.config.ts の output: "standalone" を使う）
# デプロイ手順は README の「Cloud Run へのデプロイ」を参照

FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-slim AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=8080
# root で動かさない（node イメージに入っている node ユーザーを使う）
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
USER node
EXPOSE 8080
# APIキー（GEMINI_API_KEY）はイメージに入れず、Cloud Run の環境変数・シークレットで渡す
CMD ["node", "server.js"]
