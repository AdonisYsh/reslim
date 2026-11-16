FROM mambaorg/micromamba:1.5.8
RUN micromamba install -y -n base -c conda-forge numpy pandas python=3.12
COPY --chown=$MAMBA_USER:$MAMBA_USER main.py /home/mambauser/main.py
CMD ["python", "/home/mambauser/main.py"]
