import { NextRequest, NextResponse } from 'next/server'
import { getUniversityStore } from '@/lib/storage'
import { algorandClient } from '@/lib/algorand-client'
import { requireAdminSession } from '@/lib/server-auth'

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAdminSession(request)
    if (!auth.ok) return auth.response

    const { studentAddress, universityAddress, course, txId } = await request.json()

    // Validate required fields
    if (!studentAddress || !universityAddress || !course || !txId) {
      return NextResponse.json(
        { 
          success: false, 
          error: 'Missing required fields: studentAddress, universityAddress, course, txId' 
        },
        { status: 400 }
      )
    }

    // Validate course object
    if (!course.name || !course.grade || !course.date) {
      return NextResponse.json(
        { 
          success: false, 
          error: 'Course must have name, grade, and date fields' 
        },
        { status: 400 }
      )
    }

    // Verify transaction via indexer
    let transactionInfo
    try {
      const indexer = algorandClient.getIndexer()
      const txnResponse = await indexer.lookupTransactionByID(txId).do()
      transactionInfo = txnResponse.transaction
      
      if (!transactionInfo) {
        return NextResponse.json(
          { 
            success: false, 
            error: 'Transaction not found on blockchain' 
          },
          { status: 404 }
        )
      }
    } catch (error) {
      console.error('Error verifying transaction:', error)
      return NextResponse.json(
        { 
          success: false, 
          error: 'Failed to verify transaction on blockchain' 
        },
        { status: 500 }
      )
    }

    // Check that the transaction sender matches the university address
    if (transactionInfo.sender !== universityAddress) {
      return NextResponse.json(
        { 
          success: false, 
          error: 'Transaction sender does not match university address' 
        },
        { status: 403 }
      )
    }

    // Check that sender has university role (role=1)
    try {
      const senderRole = await algorandClient.getUserRole(universityAddress)
      if (senderRole !== 1) {
        return NextResponse.json(
          { 
            success: false, 
            error: 'Sender does not have university role (role=1)' 
          },
          { status: 403 }
        )
      }
    } catch (error) {
      console.error('Error checking sender role:', error)
      return NextResponse.json(
        { 
          success: false, 
          error: 'Failed to verify sender role' 
        },
        { status: 500 }
      )
    }

    // Get the university store (SQLite locally, Postgres when DATABASE_URL is set)
    const universityStore = getUniversityStore()

    // Check if transcript exists, create or update accordingly
    let transcript
    try {
      const existingTranscript = await universityStore.getTranscript(studentAddress)
      
      if (existingTranscript) {
        // Add course to existing transcript
        transcript = await universityStore.addCourse(studentAddress, course)
      } else {
        // Create new transcript with the course. If a concurrent request created it first
        // (unique student address), add the course to that one instead of failing.
        try {
          transcript = await universityStore.createTranscript({
            studentAddress,
            universityAddress,
            courses: [course],
            ipfs_cid: undefined
          })
        } catch (createError) {
          if (createError instanceof Error && createError.message.startsWith('Transcript already exists')) {
            transcript = await universityStore.addCourse(studentAddress, course)
          } else {
            throw createError
          }
        }
      }
    } catch (error) {
      console.error('Error updating transcript:', error)
      return NextResponse.json(
        { 
          success: false, 
          error: 'Failed to update transcript in database' 
        },
        { status: 500 }
      )
    }

    return NextResponse.json({
      success: true,
      transcript: {
        id: transcript.id,
        studentAddress: transcript.studentAddress,
        universityAddress: transcript.universityAddress,
        courses: transcript.courses,
        createdAt: transcript.createdAt,
        updatedAt: transcript.updatedAt
      },
      hash: transcript.hash
    })

  } catch (error) {
    console.error('Error in update-transcript API:', error)
    return NextResponse.json(
      { 
        success: false, 
        error: 'Internal server error' 
      },
      { status: 500 }
    )
  }
}