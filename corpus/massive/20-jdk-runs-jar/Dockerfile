FROM eclipse-temurin:21-jdk
WORKDIR /app
COPY Hello.java .
RUN javac Hello.java && jar cfe app.jar Hello Hello.class && rm Hello.java Hello.class
CMD ["java", "-jar", "app.jar"]
