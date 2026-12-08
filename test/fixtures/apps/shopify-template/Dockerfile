# Same shape as the Dockerfile of Shopify's app template (Remix / React Router):
# install production dependencies, build, start with `npm run docker-start`.
FROM node:22-bookworm-slim
EXPOSE 3000
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY . .
RUN npm run build
CMD ["npm", "run", "docker-start"]
