// Keep the platform ABI (including Darwin and musl termios) in the system headers.
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdatomic.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>

static struct termios saved;
static _Atomic int pending;

static void record_signal(int signo) {
    if (signo == SIGTSTP) {
        int none = 0;
        atomic_compare_exchange_strong(&pending, &none, -1);
    } else {
        atomic_store(&pending, signo);
    }
}

int volt_init(void) {
    struct sigaction action = {0};
    action.sa_handler = record_signal;
    sigemptyset(&action.sa_mask);
    if (tcgetattr(STDIN_FILENO, &saved) < 0) return -1;
    const int signals[] = {SIGINT, SIGTERM, SIGHUP, SIGQUIT, SIGTSTP};
    for (size_t i = 0; i < sizeof(signals) / sizeof(signals[0]); ++i) {
        if (sigaction(signals[i], &action, NULL) < 0) return -1;
    }
    return 0;
}

int volt_signal(void) { return atomic_exchange(&pending, 0); }
int volt_suspend(void) { return raise(SIGSTOP); }

int volt_mode(int raw) {
    struct termios mode = saved;
    if (raw) {
        cfmakeraw(&mode);
        mode.c_oflag = saved.c_oflag;
    }
    int result;
    do {
        result = tcsetattr(STDIN_FILENO, TCSANOW, &mode);
    } while (result < 0 && errno == EINTR);
    return result;
}

int volt_size(unsigned short *dimensions) {
    struct winsize size;
    if (ioctl(STDOUT_FILENO, TIOCGWINSZ, &size) < 0) return -1;
    dimensions[0] = size.ws_col;
    dimensions[1] = size.ws_row;
    return 0;
}

int volt_ready(void) {
    struct pollfd fd = {.fd = STDIN_FILENO, .events = POLLIN};
    int code = poll(&fd, 1, 0);
    return code < 0 && errno == EINTR ? 0 : code;
}
