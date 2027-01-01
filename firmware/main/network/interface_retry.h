/**
 * @file interface_retry.h
 * @brief Independent retry timing for one network interface owned by the manager task.
 */
#pragma once

#include <cstdint>

/** @brief Keep a failed interface pending even after its requested settings have been saved. */
class InterfaceRetry {
public:
    /**
     * @brief Schedule changed settings or retry a previous failure on explicit apply.
     * @param changed True on initial configuration or when this interface's settings changed.
     */
    void request(bool changed)
    {
        if (changed || nextUs_ >= 0)
            nextUs_ = 0;
    }

    /**
     * @brief Check whether the manager should start an attempt.
     * @param nowUs Current monotonic uptime in microseconds.
     * @return True for an initial request or an elapsed retry delay.
     */
    bool due(std::int64_t nowUs) const
    {
        return nextUs_ >= 0 && nowUs >= nextUs_;
    }

    /**
     * @brief Clear a completed request or wait five seconds after a failure.
     * @param success Whether the interface settings were applied successfully.
     * @param nowUs Monotonic uptime in microseconds after the attempt.
     */
    void complete(bool success, std::int64_t nowUs)
    {
        nextUs_ = success ? -1 : nowUs + 5'000'000;
    }

private:
    std::int64_t nextUs_ = -1;  ///< Negative while idle, zero for an immediate attempt.
};
