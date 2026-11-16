FROM python:3.12-slim
RUN pip install uv
RUN uv pip install --system numpy pandas
COPY main.py /main.py
CMD ["python", "/main.py"]
