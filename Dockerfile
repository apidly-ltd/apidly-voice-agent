# Small image: Node only, no dependencies to install.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json business.example.json ./
COPY src ./src
COPY public ./public
RUN mkdir -p data && chown node:node data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "src/index.js"]
