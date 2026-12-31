# Build from the repository root: docker build -f relay/Dockerfile .
FROM node:22-alpine
WORKDIR /app
RUN echo '{"type":"module"}' > package.json && npm install --omit=dev --no-audit --no-fund ws@8.18.0
COPY relay/server.js relay/server.js
COPY src/main/joinPage.js src/main/joinPage.js
USER node
ENV NODE_ENV=production PORT=8080 TRUST_PROXY=1
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=4s --start-period=5s CMD wget -qO- http://127.0.0.1:8080/health || exit 1
CMD ["node", "--max-old-space-size=192", "relay/server.js"]
