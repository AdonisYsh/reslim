FROM python:3.12-slim
RUN pip install --upgrade pip setuptools wheel
RUN pip install numpy scipy
COPY main.py /main.py
CMD ["python", "/main.py"]
