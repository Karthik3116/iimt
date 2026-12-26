FROM python:3.11-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PLAYWRIGHT_BROWSERS_PATH=/opt/playwright

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
    && python -m playwright install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/*

RUN useradd -m -u 1000 appuser

COPY --chown=appuser:appuser app.py .

USER appuser
ENV HOME=/home/appuser \
    PATH=/home/appuser/.local/bin:$PATH

RUN python -c "from playwright.sync_api import sync_playwright; driver = sync_playwright().start(); driver.chromium.launch(headless=True).close(); driver.stop()"

EXPOSE 10000

CMD ["sh", "-c", "echo Starting OLT relay on port ${PORT:-10000} && exec uvicorn app:app --host 0.0.0.0 --port ${PORT:-10000}"]
