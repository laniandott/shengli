FROM node:22-alpine

WORKDIR /app

COPY server.js index.html styles.css algorithm.js app.js manifest.webmanifest sw.js ./
COPY icons/ ./icons/

RUN mkdir -p /data

ENV PORT=80
ENV DATA_DIR=/data

EXPOSE 80

CMD ["node", "server.js"]
