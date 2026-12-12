#pragma once

void rtc_test_lock_libc();
void rtc_test_unlock_libc();
int rtc_test_setenv(const char* name, const char* value, int overwrite);

#define __LIBC_LOCK() rtc_test_lock_libc()
#define __LIBC_UNLOCK() rtc_test_unlock_libc()
#define setenv rtc_test_setenv
