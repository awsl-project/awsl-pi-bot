#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <seccomp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#define CHECK(call) do { if ((call) < 0) { perror(#call); _exit(1); } } while (0)

static void drop(uid_t uid) {
    CHECK(setgroups(0, NULL));
    CHECK(setgid(1001));
    CHECK(setuid(uid));
}

static void isolate(void) {
    int deny[] = {
        SCMP_SYS(socket), SCMP_SYS(connect), SCMP_SYS(ptrace),
        SCMP_SYS(process_vm_readv), SCMP_SYS(process_vm_writev),
        SCMP_SYS(pidfd_getfd), SCMP_SYS(shmget), SCMP_SYS(msgget),
        SCMP_SYS(semget), SCMP_SYS(unshare), SCMP_SYS(setns),
        SCMP_SYS(io_uring_setup), SCMP_SYS(keyctl), SCMP_SYS(request_key),
        SCMP_SYS(add_key), SCMP_SYS(bpf), SCMP_SYS(perf_event_open)
    };
    scmp_filter_ctx ctx = seccomp_init(SCMP_ACT_ALLOW);
    if (!ctx) _exit(1);
    for (size_t i = 0; i < sizeof(deny)/sizeof(*deny); ++i)
        CHECK(seccomp_rule_add(ctx, SCMP_ACT_ERRNO(EPERM), deny[i], 0));
    CHECK(seccomp_load(ctx));
    seccomp_release(ctx);
}

static void serve(int bin, int fd) {
    signal(SIGCHLD, SIG_DFL);
    CHECK(dup2(fd, 0));
    CHECK(dup2(fd, 1));
    char token[33];
    alarm(5);
    if (recv(fd, token, sizeof(token), MSG_WAITALL) != sizeof(token) || token[32] != '\n') _exit(1);
    alarm(0);
    token[32] = 0;
    if (strspn(token, "0123456789abcdef") != 32) _exit(1);
    char *args[] = {"pi-env", "serve", "--token", token, NULL};
    char *env[] = {"HOME=/tmp", "PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8", NULL};
    CHECK(fexecve(bin, args, env));
}

static void sandbox(int slot, const char *root) {
    struct sockaddr_un addr = {.sun_family = AF_UNIX};
    snprintf(addr.sun_path, sizeof(addr.sun_path), "/run/pi/%d.sock", slot);
    int listener = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    CHECK(listener);
    if (unlink(addr.sun_path) && errno != ENOENT) CHECK(-1);
    CHECK(bind(listener, (void *)&addr, sizeof(addr)));
    CHECK(listen(listener, 8));
    int ready[2];
    CHECK(pipe2(ready, O_CLOEXEC));
    pid_t child = fork();
    CHECK(child);
    if (child) {
        close(listener);
        close(ready[1]);
        char ack;
        if (read(ready[0], &ack, 1) != 1) _exit(1);
        close(ready[0]);
        return;
    }
    close(ready[0]);
    CHECK(clearenv());
    int bin = open("/opt/runner/pi-env", O_RDONLY | O_CLOEXEC);
    CHECK(bin);
    int dir = open(root, O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    CHECK(dir);
    CHECK(fchdir(dir));
    close(dir);
    CHECK(chroot("."));
    CHECK(chdir("/"));
    drop(10000 + slot);
    CHECK(prctl(PR_SET_PDEATHSIG, SIGKILL));
    CHECK(setrlimit(RLIMIT_NPROC, &(struct rlimit){64, 64}));
    CHECK(setrlimit(RLIMIT_CORE, &(struct rlimit){0, 0}));
    isolate();
    signal(SIGCHLD, SIG_IGN);
    CHECK(write(ready[1], "1", 1));
    close(ready[1]);
    for (;;) {
        int fd = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
        if (fd < 0 && errno == EINTR) continue;
        CHECK(fd);
        if (fork() == 0) serve(bin, fd);
        close(fd);
    }
}

int main(int argc, char **argv) {
    CHECK(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0));
    CHECK(close_range(3, ~0U, 0));
    if (getuid() == 0) {
        umask(0007);
        if (argc == 1) {
            CHECK(seteuid(1000));
            if (mkdir("/data/workspace", 0770) && errno != EEXIST) CHECK(-1);
            CHECK(seteuid(0));
            sandbox(0, "/data/workspace");
        } else {
            if (!access("/jails/0/workspace", F_OK)) sandbox(0, "/jails/0");
            for (int i = 1; i <= 8; i++) {
                char root[32], path[64];
                snprintf(root, sizeof(root), "/jails/%d", i);
                snprintf(path, sizeof(path), "%s/workspaces", root);
                if (!access(path, F_OK)) sandbox(i, root);
            }
        }
        drop(1000);
    }
    char *args[argc + 3];
    args[0] = "/usr/bin/tini";
    args[1] = "--";
    args[2] = "/usr/local/bin/awsl-pi-bot";
    memcpy(args + 3, argv + 1, argc * sizeof(*argv));
    CHECK(execv(args[0], args));
}
