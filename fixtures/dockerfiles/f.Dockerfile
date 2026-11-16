# Fixture f: bytes that stay stored in the image but are hidden later.
#   1-3  a file downloaded in one layer and deleted in a later layer
#   4-5  a directory removed with rm -rf, then recreated in a later layer
#   6    a directory removed and recreated inside one RUN (overlayfs normally
#        records this as an opaque-directory marker, not per-file whiteouts)
# The ARGs are in scope for every RUN, so BuildKit records them in each
# history entry ("RUN |2 MAVEN_VERSION=... /bin/sh -c ...").
FROM alpine:3.24.1

ARG MAVEN_VERSION=3.9.11
ARG MAVEN_SHA512=bcfe4fe305c962ace56ac7b5fc7a08b87d5abd8b7e89027ab251069faebee516b0ded8961445d6d91ec1985dfe30f8153268843c89aa392733d1a3ec956c9978

# 1. Download the Maven distribution.
RUN wget -q -O /tmp/apache-maven.tar.gz "https://repo1.maven.org/maven2/org/apache/maven/apache-maven/${MAVEN_VERSION}/apache-maven-${MAVEN_VERSION}-bin.tar.gz" \
 && echo "${MAVEN_SHA512}  /tmp/apache-maven.tar.gz" | sha512sum -c -

# 2. Unpack it.
RUN mkdir -p /opt/maven \
 && tar -xzf /tmp/apache-maven.tar.gz -C /opt/maven --strip-components=1

# 3. Delete the download. Its bytes stay stored in layer 1.
RUN rm /tmp/apache-maven.tar.gz

# 4. Remove the whole install directory...
RUN rm -rf /opt/maven

# 5. ...and recreate it in a later layer, this time downloading, unpacking
#    and deleting the tarball inside one RUN.
RUN mkdir -p /opt/maven \
 && wget -q -O /tmp/apache-maven.tar.gz "https://repo1.maven.org/maven2/org/apache/maven/apache-maven/${MAVEN_VERSION}/apache-maven-${MAVEN_VERSION}-bin.tar.gz" \
 && echo "${MAVEN_SHA512}  /tmp/apache-maven.tar.gz" | sha512sum -c - \
 && tar -xzf /tmp/apache-maven.tar.gz -C /opt/maven --strip-components=1 \
 && rm /tmp/apache-maven.tar.gz

# 6. Replace the bundled configuration: remove and recreate conf/ in one RUN.
RUN rm -rf /opt/maven/conf \
 && mkdir -p /opt/maven/conf \
 && printf '<settings/>\n' > /opt/maven/conf/settings.xml

ENV MAVEN_HOME=/opt/maven
