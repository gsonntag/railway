# A throwaway Linux host for Railyard's real-SSH checks: Ubuntu 24.04 with systemd and
# logind (so KillUserProcesses can be tested), sshd with key login only, the build machine's
# Node.js binary and the fake Pi. Build: docker build --network host -t railyard-test-host:24.04 <folder>
# (the folder holds this file, a Node.js 22 binary named node, and tests/fake-pi.cjs named pi).
# Run: tests/real-ssh/host.sh.
FROM ubuntu:24.04
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv libpam-systemd dbus openssh-server ca-certificates procps iproute2 \
 && rm -rf /var/lib/apt/lists/*
RUN useradd -m -s /bin/bash railyard \
 && install -d -m 700 -o railyard -g railyard /home/railyard/.ssh \
 && printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\n' > /etc/ssh/sshd_config.d/railyard-test.conf \
 && systemctl enable ssh.service
COPY node /usr/local/bin/node
COPY pi /usr/local/bin/pi
CMD ["/sbin/init"]
