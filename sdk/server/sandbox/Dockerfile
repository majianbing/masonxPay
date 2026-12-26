FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src src
RUN npm run build
COPY sandbox/*.mjs sandbox/
RUN mkdir /app/integration && chown node /app/integration
USER node
