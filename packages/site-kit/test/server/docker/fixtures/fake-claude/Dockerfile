# The Ask box with a stand-in `claude` ahead of the real one on PATH, for
# ../../ask.test.ts. Nothing built from this calls a model.
FROM site-ask-box
COPY claude /usr/local/sbin/claude
RUN chmod 0755 /usr/local/sbin/claude
