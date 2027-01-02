/** @file guarded_relay.inc @brief Guarded ON for fixtures without a physical I2C bus. */

/** @brief Simulate an ON requiring a continuous relay observation.
 * @param id Simulated relay identifier.
 * @param expiresAtUs Latest permissible write time.
 * @param relayGeneration Required output epoch.
 * @return ESP_OK on confirmed ON, otherwise an epoch, deadline or write error.
 */
esp_err_t hardware_io_set_relay_guarded(std::string_view id,
                                        std::int64_t expiresAtUs,
                                        std::uint32_t relayGeneration)
{
    HardwareIoChannelState channel;
    if (hardware_io_read_relay(id, channel) != ESP_OK || !channel.fresh
        || channel.generation != relayGeneration)
        return ESP_ERR_INVALID_STATE;
    return hardware_io_set_relay_until(id, true, expiresAtUs);
}

/**
 * @brief Require confirmed relay observations before starting a dependent output.
 * @param id Simulated relay identifier.
 * @param expiresAtUs Latest permissible write time.
 * @param relayGeneration Required output epoch.
 * @param requiredOn Prerequisite ON observations.
 * @param count Number of prerequisites.
 * @return ESP_OK on confirmed ON, otherwise an interlock, deadline or write error.
 */
esp_err_t hardware_io_set_relay_interlocked(std::string_view id,
                                            std::int64_t expiresAtUs,
                                            std::uint32_t relayGeneration,
                                            const HardwareRelayGuard* requiredOn,
                                            std::size_t count)
{
    if (!requiredOn || !count || expiresAtUs <= 0)
        return ESP_ERR_INVALID_ARG;
    for (std::size_t i = 0; i < count; ++i) {
        HardwareIoChannelState state;
        if (hardware_io_read_relay(requiredOn[i].id, state) != ESP_OK || !state.fresh
            || !state.value || state.generation != requiredOn[i].generation)
            return ESP_ERR_INVALID_STATE;
    }
    return hardware_io_set_relay_guarded(id, expiresAtUs, relayGeneration);
}

/**
 * @brief Verify the relay epoch and every required level before simulated ON.
 * @param id Simulated relay identifier.
 * @param expiresAtUs Latest permissible write time.
 * @param relayGeneration Expected relay epoch.
 * @param[in,out] guards Required levels and conflicting observations.
 * @param count Number of protected contacts.
 * @return ESP_OK on confirmed ON, otherwise an input, epoch, deadline or write error.
 */
esp_err_t hardware_io_set_relay_guarded(std::string_view id,
                                        std::int64_t expiresAtUs,
                                        std::uint32_t relayGeneration,
                                        HardwareInputGuard* guards,
                                        std::size_t count)
{
    HardwareIoChannelState channel;
    if (!guards || !count || hardware_io_read_relay(id, channel) != ESP_OK || !channel.fresh
        || channel.generation != relayGeneration)
        return ESP_ERR_INVALID_STATE;
    bool matched = true;
    bool inactive_seen = false;
    for (std::size_t i = 0; i < count; ++i) {
        auto& guard = guards[i];
        if (hardware_io_read_input(guard.id, channel) != ESP_OK || !channel.fresh)
            return ESP_ERR_INVALID_STATE;
        matched &= guard.matches(channel, inactive_seen);
    }
    return matched ? hardware_io_set_relay_until(id, true, expiresAtUs) : ESP_ERR_INVALID_STATE;
}
