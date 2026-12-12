FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

# Install Xvfb + Firefox system dependencies required by Camoufox
RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb \
    xauth \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
    && python -m playwright install-deps firefox \
    && rm -rf /var/lib/apt/lists/*

# Run as UID 1000 so the image works on both Render and Hugging Face Spaces
RUN useradd -m -u 1000 appuser
COPY --chown=appuser:appuser app.py .

USER appuser
ENV HOME=/home/appuser \
    PATH=/home/appuser/.local/bin:$PATH

# Pre-download the Camoufox Firefox binary into appuser's cache during build
RUN python -m camoufox fetch

EXPOSE 7860

CMD ["sh", "-c", "exec xvfb-run -a -s '-screen 0 1920x1080x24' uvicorn app:app --host 0.0.0.0 --port ${PORT:-7860}"]