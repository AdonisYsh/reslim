FROM python:3.12-slim
WORKDIR /app
RUN pip download --no-cache-dir -d /wheels requests==2.32.3 \
 && pip install --no-cache-dir --no-index --find-links=/wheels requests==2.32.3
COPY app.py .
CMD ["python", "app.py"]
