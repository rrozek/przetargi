# Sourced by the deploy scripts (cd'd to the checkout): env_key NAME prints NAME from the environment, else its last
# line in .env, like compose reads it (surrounding quotes dropped; an unquoted value ends at " #", a comment).
env_key() {
  local v=${!1:-}
  if [ -z "$v" ] && [ -f .env ]; then
    v=$(sed -n "s/^$1=//p" .env | tail -n 1 | tr -d '\r')
    case $v in
      \"*\"|\'*\') v=${v:1:${#v}-2} ;;
      *) v=${v%%[[:space:]]#*} ;;
    esac
  fi
  printf '%s' "$v"
}

# stack_profiles prints the compose profiles of the sites this host runs: the grants pair (ADR 0008) once .env has its address
stack_profiles() {
  printf -- '--profile auth'
  [ -z "$(env_key GRANTS_BASE_URL)" ] || printf -- ' --profile grants'
}

# s3_args s3://<bucket>/<key> [--prefix] prints "--bucket <bucket> --key <key>" (or --prefix) for aws s3api; neither
# contains whitespace (PRZETARGI_S3_BACKUP is s3://<bucket>/<prefix>)
s3_args() {
  local p=${1#s3://}
  printf -- '--bucket %s %s %s' "${p%%/*}" "${2:---key}" "${p#*/}"
}
