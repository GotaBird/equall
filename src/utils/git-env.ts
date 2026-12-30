// The environment git is started with. The scanned folder alone decides which repository is read,
// so git gets the variables listed here and no other: a new variable is left out until it is added.
const KEPT = [
  // Where git finds itself, its libraries, the user's own configuration and temporary files.
  'PATH', 'LD_LIBRARY_PATH', 'HOME', 'XDG_CONFIG_HOME', 'TMPDIR', 'TMP', 'TEMP',
  // Who runs it: git compares this with the owner of the repository.
  'USER', 'LOGNAME', 'USERNAME', 'SUDO_UID',
  // The language and encoding of a program that git starts.
  'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES',
  // Windows: the same things, under its own names.
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ALLUSERSPROFILE', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'MSYSTEM',
  // How far up git looks for the repository. They do not name one.
  'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  // What git must not do. They can only refuse.
  'GIT_NO_LAZY_FETCH', 'GIT_ALLOW_PROTOCOL', 'GIT_PROTOCOL_FROM_USER',
  // How to reach the remote: a partial clone downloads a missing file when it is read.
  'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'SSH_ASKPASS', 'GIT_ASKPASS', 'GIT_TERMINAL_PROMPT',
  'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT', 'GIT_SSL_CAINFO', 'GIT_SSL_CAPATH', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
]

export function gitEnvironment(from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(KEPT.filter((name) => from[name] !== undefined).map((name) => [name, from[name]]))
}
