/**
 * @file lock.h
 * @brief Host substitutes for the C library clock locks.
 */
#pragma once

/** @brief Track exclusive access to process time settings. */
void rtc_test_lock_libc();
/** @brief Release the lock protecting process time settings. */
void rtc_test_unlock_libc();
/**
 * @brief Intercept a change to the process time-zone environment.
 * @param name Environment variable to set.
 * @param value String assigned to the variable.
 * @param overwrite Whether an existing value may be replaced.
 * @return Zero when the environment update succeeds.
 */
int rtc_test_setenv(const char* name, const char* value, int overwrite);

#define __LIBC_LOCK() rtc_test_lock_libc()
#define __LIBC_UNLOCK() rtc_test_unlock_libc()
#define setenv rtc_test_setenv
