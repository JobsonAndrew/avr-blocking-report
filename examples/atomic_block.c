#include <stdint.h>
#include <util/atomic.h>

volatile uint8_t shared;

int main(void)
{
    ATOMIC_BLOCK(ATOMIC_RESTORESTATE) {
        shared++;
    }
    return 0;
}
