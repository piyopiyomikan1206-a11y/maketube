FROM node:20-slim

RUN apt-get update && \
    apt-get install -y python3 python3-pip curl ca-certificates && \
    pip install --no-cache-dir --break-system-packages -U --pre "yt-dlp[default]" requests && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm install --production
COPY . .

EXPOSE 3000
CMD ["sh", "-c", "yt-dlp -U --update-to nightly || true; npm start"]
