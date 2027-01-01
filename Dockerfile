FROM node:20-alpine

WORKDIR /app

COPY ["Nexus Domain - Transfer", "/app"]

EXPOSE 8642

CMD ["npm", "start"]