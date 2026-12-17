# Imagem do backend da Clarinha. Segredos NÃO entram aqui: vêm do .env local em tempo de execução.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production NODE_NO_WARNINGS=1
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY migrations ./migrations
COPY painel ./painel
RUN mkdir -p /dados /run/clarinha-assinador && chown node:node /dados /run/clarinha-assinador
USER node
EXPOSE 3000
HEALTHCHECK --interval=20s --timeout=5s --retries=5 CMD wget -qO- http://127.0.0.1:3000/saude >/dev/null || exit 1
CMD ["node", "src/main.ts"]
