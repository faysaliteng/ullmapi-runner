# One ullmapi Computer task: the same tools as the VPS sandbox, plus Node for the runner.
# install-node.sh builds this on each node; node.ts starts one container per task (src/session.ts).
FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl wget jq openssl dnsutils whois netcat-openbsd iputils-ping \
      python3 python3-requests python3-bs4 python3-pip python3-venv git unzip \
      chromium fonts-liberation \
      nmap sqlmap whatweb \
 && rm -rf /var/lib/apt/lists/* /usr/share/doc/* /usr/share/man/*
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
RUN mkdir -p /work && chown node:node /work
USER node
ENV LANG=C.UTF-8 PYTHONDONTWRITEBYTECODE=1 WORK_DIR=/work
CMD ["node_modules/.bin/tsx", "src/session.ts"]
