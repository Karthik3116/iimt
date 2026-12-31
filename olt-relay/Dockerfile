FROM python:3.11-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    CHROME_PATH=/usr/bin/chromium

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    chromium \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

RUN useradd -m -u 1000 appuser

COPY --chown=appuser:appuser app.py browser_pool.py .

USER appuser
ENV HOME=/home/appuser \
    PATH=/home/appuser/.local/bin:$PATH

RUN python -c "from app import launch_browser; p = launch_browser(); p.quit()" \
    && rm -rf /tmp/DrissionPage

EXPOSE 10000

CMD ["sh", "-c", "echo Starting OLT relay on port ${PORT:-10000} && exec uvicorn app:app --host 0.0.0.0 --port ${PORT:-10000}"]
