# The build box with a fake wrangler ahead of the real one on PATH, for
# ../../build.test.ts. Nothing built from this uploads anywhere.
FROM site-build-box
COPY wrangler /usr/local/sbin/wrangler
RUN chmod 0755 /usr/local/sbin/wrangler
