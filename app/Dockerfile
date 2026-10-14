FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

# on copie package.json d'abord pour profiter du cache des layers
COPY package*.json ./
RUN npm install --omit=dev

COPY . .

# on ne tourne pas en root
USER node
EXPOSE 3000
CMD ["node", "server.js"]
