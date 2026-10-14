FROM mcr.microsoft.com/playwright:v1.59.1-noble

ENV PYTHONUNBUFFERED=1 \
    NODE_ENV=production

WORKDIR /app

# Python deps first for layer caching.
COPY requirements.txt .
RUN python3 -m pip install --no-cache-dir -r requirements.txt

# Node deps for the Playwright bridge and manager.
COPY bridge/node-bridge/package*.json bridge/node-bridge/
RUN cd bridge/node-bridge && npm ci --omit=dev

COPY . .

EXPOSE 8000 8765-8800

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]
