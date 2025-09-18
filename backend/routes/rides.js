const express = require('express');
const pool = require('../db');
const { verifyToken } = require('./auth');

const router = express.Router();

// Create a new ride (offer ride)
router.post('/offer', verifyToken, async (req, res) => {
  try {
    const { origin, destination, departure_time, available_seats, price_per_seat } = req.body;
    const driver_id = req.userId;

    const newRide = await pool.query(
      `INSERT INTO rides (driver_id, origin, destination, departure_time, available_seats, price_per_seat) 
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [driver_id, origin, destination, departure_time, available_seats, price_per_seat]
    );

    res.status(201).json({
      message: 'Ride created successfully',
      ride: newRide.rows[0]
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Search for rides
router.get('/search', async (req, res) => {
  try {
    const { origin, destination, date } = req.query;
    
    let query = `
      SELECT r.*, u.name as driver_name, u.phone as driver_phone,
             r.available_seats - COALESCE(SUM(b.seats_booked), 0) as remaining_seats
      FROM rides r
      JOIN users u ON r.driver_id = u.id
      LEFT JOIN bookings b ON r.id = b.ride_id AND b.booking_status = 'confirmed'
      WHERE r.status = 'active'
    `;
    
    const params = [];
    const conditions = [];

    if (origin) {
      params.push(origin);
      conditions.push(`LOWER(r.origin) LIKE LOWER($${params.length})`);
    }
    
    if (destination) {
      params.push(destination);
      conditions.push(`LOWER(r.destination) LIKE LOWER($${params.length})`);
    }
    
    if (date) {
      params.push(date);
      conditions.push(`DATE(r.departure_time) = $${params.length}`);
    }

    if (conditions.length > 0) {
      query += ' AND ' + conditions.join(' AND ');
    }

    query += ' GROUP BY r.id, u.name, u.phone';
    query += ' HAVING r.available_seats - COALESCE(SUM(b.seats_booked), 0) > 0';
    query += ' ORDER BY r.departure_time ASC';

    const rides = await pool.query(query, params);
    res.json(rides.rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Book a ride
router.post('/book/:rideId', verifyToken, async (req, res) => {
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');
    
    const rideId = req.params.rideId;
    const passengerId = req.userId;
    const { seats_booked = 1 } = req.body;

    // Check if ride exists and has available seats
    const rideQuery = await client.query(
      `SELECT r.*, 
              r.available_seats - COALESCE(SUM(b.seats_booked), 0) as remaining_seats
       FROM rides r
       LEFT JOIN bookings b ON r.id = b.ride_id AND b.booking_status = 'confirmed'
       WHERE r.id = $1 AND r.status = 'active'
       GROUP BY r.id`,
      [rideId]
    );

    if (rideQuery.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Ride not found' });
    }

    const ride = rideQuery.rows[0];

    // Check if user is the driver
    if (ride.driver_id === passengerId) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'You cannot book your own ride' });
    }

    // Check available seats
    if (ride.remaining_seats < seats_booked) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Not enough available seats' });
    }

    // Check if user already booked this ride
    const existingBooking = await client.query(
      'SELECT * FROM bookings WHERE ride_id = $1 AND passenger_id = $2',
      [rideId, passengerId]
    );

    if (existingBooking.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'You have already booked this ride' });
    }

    // Create booking
    const booking = await client.query(
      'INSERT INTO bookings (ride_id, passenger_id, seats_booked) VALUES ($1, $2, $3) RETURNING *',
      [rideId, passengerId, seats_booked]
    );

    await client.query('COMMIT');

    res.status(201).json({
      message: 'Ride booked successfully',
      booking: booking.rows[0]
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client.release();
  }
});

// Get user's rides (as driver)
router.get('/my-offers', verifyToken, async (req, res) => {
  try {
    const rides = await pool.query(
      `SELECT r.*, 
              r.available_seats - COALESCE(SUM(b.seats_booked), 0) as remaining_seats,
              COUNT(DISTINCT b.passenger_id) as total_passengers
       FROM rides r
       LEFT JOIN bookings b ON r.id = b.ride_id AND b.booking_status = 'confirmed'
       WHERE r.driver_id = $1
       GROUP BY r.id
       ORDER BY r.departure_time DESC`,
      [req.userId]
    );
    res.json(rides.rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get user's bookings (as passenger)
router.get('/my-bookings', verifyToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT b.*, r.origin, r.destination, r.departure_time, u.name AS driver_name, u.phone AS driver_phone
       FROM bookings b
       JOIN rides r ON b.ride_id = r.id
       JOIN users u ON r.driver_id = u.id
       WHERE b.passenger_id = $1 AND b.booking_status != 'cancelled'`,
      [req.userId]
    );
    res.json(result.rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
});


// Cancel booking
router.delete('/booking/:bookingId', verifyToken, async (req, res) => {
  try {
    const result = await pool.query(
      'UPDATE bookings SET booking_status = $1 WHERE id = $2 AND passenger_id = $3 RETURNING *',
      ['cancelled', req.params.bookingId, req.userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Booking not found' });
    }

    res.json({ message: 'Booking cancelled successfully' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;