# One ullmapi Computer task: the same tools as the VPS sandbox, plus Node for the runner.
# install-node.sh builds this on each node; node.ts starts one container per task (src/session.ts).
FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl wget jq openssl dnsutils whois netcat-openbsd iputils-ping \
      python3 python3-requests python3-bs4 python3-pip python3-venv git unzip \
      chromium fonts-liberation xvfb \
      nmap sqlmap whatweb \
 && rm -rf /var/lib/apt/lists/* /usr/share/doc/* /usr/share/man/*
# A real (not headless) browser for tasks that need one: the Akron Browser Bot extension, pinned, driven by src/browser.ts.
ARG AKRON_REF=c69be983d0f50f3c1ed903ce73112f4161f0453b
RUN git init -q /opt/akron \
 && git -C /opt/akron fetch -q --depth 1 https://github.com/faysaliteng/akron-browser-bot.git $AKRON_REF \
 && git -C /opt/akron checkout -q FETCH_HEAD && rm -rf /opt/akron/.git \
 && printf '#!/bin/sh\nexec /app/node_modules/.bin/tsx /app/src/browser.ts "$@"\n' > /usr/local/bin/akron-browser \
 && chmod 755 /usr/local/bin/akron-browser
# opencode, the coding agent `oc` runs (bin/oc), pinned; svc keeps hosted programs running on full computers.
RUN npm install -g --no-audit --no-fund opencode-ai@1.19.6 && npm cache clean --force
COPY bin/svc bin/oc /usr/local/bin/
RUN chmod 755 /usr/local/bin/svc /usr/local/bin/oc
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
RUN mkdir -p /work && chown node:node /work
USER node
ENV LANG=C.UTF-8 PYTHONDONTWRITEBYTECODE=1 WORK_DIR=/work
CMD ["node_modules/.bin/tsx", "src/session.ts"]
