/**
 * @file ibutton_fake.h
 * @brief Test controls for 1-Wire keys and reader state.
 */
#pragma once
#include "sensors/ibutton.h"

namespace ibutton_fake {
/** @brief Restore the fixture to its initial state for an independent case. */
void reset();
/**
 * @brief Simulate a worker update just before the next reader snapshot.
 * @param hook One-shot callback that can advance the clock and publish a sample.
 */
void on_next_read(void (*hook)());
/**
 * @brief Present a known key to the simulated reader.
 * @param address ROM identifier of the presented iButton.
 */
void key(std::string_view address);
/**
 * @brief Present an unconfirmed key before debounce completes.
 * @param address ROM address to present during iButton enrollment.
 */
void candidate(std::string_view address);
/** @brief Simulate removing a key from the reader. */
void release();
/**
 * @brief Inject a failure into the simulated device.
 * @param error Failure code returned or injected by the fixture.
 */
void fail(std::string_view error);
/**
 * @brief Supply the next sensor sample to the controller under test.
 * @param value Sample to make available to the controller.
 */
void reading(const IbuttonReading& value);
/**
 * @brief Supply a discovery response for the test bus.
 * @param addresses Simulated device addresses returned by discovery.
 */
void scan(const std::vector<std::string>& addresses);
/**
 * @brief Supply a discovery response for the test bus.
 * @param value Discovery result returned by the fake driver.
 */
void scan(const IbuttonScanSnapshot& value);
/**
 * @brief Inspect the last sensor configuration accepted by the fake driver.
 * @return Last set of configured sensor assignments.
 */
std::string configured();
/**
 * @brief Count explicit discovery requests since reset.
 * @return Number of scans requested from the simulated driver.
 */
unsigned scan_calls();
}  // namespace ibutton_fake
