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

# Create UID 1000 user and allow it to install fpgen's model data
RUN useradd -m -u 1000 appuser \
    && mkdir -p /usr/local/lib/python3.11/site-packages/fpgen/data \
    && chown -R appuser:appuser /usr/local/lib/python3.11/site-packages/fpgen /usr/local/lib/python3.11/site-packages/camoufox

COPY --chown=appuser:appuser app.py .

USER appuser
ENV HOME=/home/appuser \
    PATH=/home/appuser/.local/bin:$PATH

# Pre-download Camoufox, GeoIP, and the fpgen model during build
RUN python -m camoufox fetch

EXPOSE 7860

CMD ["sh", "-c", "echo Starting OLT relay on port ${PORT:-10000} && exec uvicorn app:app --host 0.0.0.0 --port ${PORT:-10000}"]