FROM node:22-alpine
WORKDIR /app
COPY server.mjs ./
USER node
ENV HOST=0.0.0.0 PORT=8790
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8790/health >/dev/null 2>&1 || exit 1
CMD ["node", "server.mjs"]
