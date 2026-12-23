FROM node:26-alpine AS build
WORKDIR /app
COPY package.json ./
RUN npm install --production
COPY . .

FROM node:26-alpine
WORKDIR /app
COPY --from=build /app .
CMD ["node", "index.js"]
