#!/bin/sh
# Starts or removes a throwaway sshd test host for Railyard's real-SSH checks.
#   tests/real-ssh/host.sh up <name> <ip> [kill]   prints a folder with ssh_config, key, known_hosts
#   tests/real-ssh/host.sh down <name> <folder>
# The key, known_hosts and ssh_config live only in that temporary folder; ~/.ssh is not touched.
# With "kill", logind is configured with KillUserProcesses=yes.
set -eu
network=railyard-test-net
command=$1
name=$2
case "$command" in
up)
  ip=$3
  kill=${4:-}
  docker network inspect "$network" >/dev/null 2>&1 || docker network create --subnet 172.29.0.0/24 "$network" >/dev/null
  dir=$(mktemp -d /tmp/railyard-ssh-XXXXXX)
  ssh-keygen -q -t ed25519 -N '' -C railyard-test -f "$dir/id"
  docker run -d --name "$name" --hostname "$name" --network "$network" --ip "$ip" --privileged --cgroupns=private \
    --tmpfs /run --tmpfs /run/lock railyard-test-host:24.04 >/dev/null
  for _ in $(seq 1 60); do
    docker exec "$name" systemctl is-active --quiet ssh 2>/dev/null && break
    sleep 0.5
  done
  # Always use this checkout's fake Pi.
  docker cp "$(dirname "$0")/../fake-pi.cjs" "$name:/usr/local/bin/pi" >/dev/null
  docker exec "$name" chmod 755 /usr/local/bin/pi
  if [ "$kill" = kill ]; then
    docker exec "$name" sh -c 'mkdir -p /etc/systemd/logind.conf.d && printf "[Login]\nKillUserProcesses=yes\n" > /etc/systemd/logind.conf.d/kill.conf && systemctl restart systemd-logind'
  fi
  docker exec -i "$name" sh -c 'cat > /home/railyard/.ssh/authorized_keys && chown railyard:railyard /home/railyard/.ssh/authorized_keys && chmod 600 /home/railyard/.ssh/authorized_keys' < "$dir/id.pub"
  for _ in $(seq 1 40); do
    ssh-keyscan -T 2 -t ed25519 "$ip" > "$dir/known_hosts" 2>/dev/null && [ -s "$dir/known_hosts" ] && break
    sleep 0.5
  done
  cat > "$dir/ssh_config" <<CONFIG
Host $name
  HostName $ip
  User railyard
  IdentityFile $dir/id
  IdentitiesOnly yes
  IdentityAgent none
  UserKnownHostsFile $dir/known_hosts
  StrictHostKeyChecking yes
  GlobalKnownHostsFile /dev/null
CONFIG
  echo "$dir"
  ;;
down)
  docker rm -f "$name" >/dev/null 2>&1 || true
  [ -n "${3:-}" ] && rm -rf "$3"
  ;;
esac
