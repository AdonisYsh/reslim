FROM maven:3.9-eclipse-temurin-21
WORKDIR /app
COPY pom.xml .
COPY src ./src
RUN mvn package
CMD ["java", "-jar", "target/demo-1.0.jar"]
